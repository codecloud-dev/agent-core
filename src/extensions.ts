// @mox/agent-core · 扩展能力：脱敏中间件 / 多 Agent 交接 / Trace 回放 / 预算护栏辅助
// 全部零依赖、平台无关。这些是「锦上添花 + P2/P3」增量能力，不侵入核心护栏与图引擎，
// 按需 import，不影响既有 bundle 体积与测试契约。

import type {
  Action, Trace, TraceStep, Handoff, RedactRule, Storage,
} from './types';
import { DEFAULT_REDACT_RULES } from './types';

// ============ 脱敏中间件 ============
// 动作参数与日志出站前过滤密钥 / PII。护栏可能拦住了动作本身，却把密钥写进了日志——
// 这个中间件堵住那条旁路。支持嵌套对象 / 数组递归。

function redactString(s: string, rules: RedactRule[]): string {
  let out = s;
  for (const rule of rules) {
    // 同一密钥可能在日志里出现多次；replace(str) 只替换首处，会留下泄露。
    // 用 split/join 做字面量全量替换，同时避免把 value 当正则解释。
    if (rule.value) out = out.split(rule.value).join(rule.replacement ?? '[REDACTED]');
  }
  return out;
}

/** 递归脱敏任意值；key 命中规则的字段整体替换，value 命中规则的字符串局部替换。 */
export function redact(value: unknown, rules: RedactRule[] = DEFAULT_REDACT_RULES): unknown {
  // 环检测：WeakSet 记录当前递归路径上的对象，遇到环返回占位符而不是继续递归；
  // MAX_DEPTH 兜底超深嵌套。两者都避免栈溢出把脱敏中间件本身变成 DoS 入口。
  const seen = new WeakSet<object>();
  const MAX_DEPTH = 64;
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === 'string') return redactString(v, rules);
    if (Array.isArray(v)) {
      if (seen.has(v)) return '[Circular]';
      if (depth >= MAX_DEPTH) return '[MaxDepth]';
      seen.add(v);
      const out = v.map((item) => walk(item, depth + 1));
      seen.delete(v); // 只检测当前路径上的环；同一对象被多处引用时各自独立脱敏
      return out;
    }
    if (v && typeof v === 'object') {
      if (seen.has(v)) return '[Circular]';
      if (depth >= MAX_DEPTH) return '[MaxDepth]';
      seen.add(v);
      const out: Record<string, unknown> = {};
      for (const [k, item] of Object.entries(v)) {
        const keyHit = rules.some((r) => r.key && r.key.test(k));
        if (keyHit) {
          out[k] = rules.find((r) => r.key && r.key.test(k))?.replacement ?? '[REDACTED]';
        } else {
          out[k] = walk(item, depth + 1);
        }
      }
      seen.delete(v);
      return out;
    }
    return v;
  };
  return walk(value, 0);
}

/** 包一个 ActionExecutor / ActionLogger 风格的回调，使其落盘前自动脱敏。 */
export function withRedaction<T extends (...args: any[]) => any>(
  fn: T,
  rules: RedactRule[] = DEFAULT_REDACT_RULES,
): (...args: Parameters<T>) => ReturnType<T> {
  return ((...args: Parameters<T>) => fn(...(args.map((a) => redact(a, rules)) as Parameters<T>))) as any;
}

// ============ 多 Agent 交接 ============

/** 构造一条 handoff 载荷（交给另一个 Agent 接力）。 */
export function createHandoff(input: Omit<Handoff, 'at'> & { at?: string }): Handoff {
  return { ...input, at: input.at ?? new Date().toISOString() };
}

/** 把 handoff 序列化进存储，接收方 Agent 按 to 取件。 */
export async function sendHandoff(storage: Storage, h: Handoff, keyPrefix = 'agent:handoff'): Promise<string> {
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await storage.setJSON(`${keyPrefix}:${h.to}:${id}`, h);
  return id;
}

/** 接收方列出发给自己的待办 handoff。 */
export async function listHandoffs(storage: Storage, to: string, keyPrefix = 'agent:handoff'): Promise<Handoff[]> {
  const keys = await storage.listKeys?.(`${keyPrefix}:${to}:`) ?? [];
  const out: Handoff[] = [];
  for (const k of keys) {
    const h = await storage.getJSON<Handoff>(k);
    if (h) out.push(h);
  }
  return out;
}

/** 取走（消费）一条 handoff（需要 Storage.delete）。 */
export async function consumeHandoff(
  storage: Storage, to: string, id: string, keyPrefix = 'agent:handoff',
): Promise<Handoff | null> {
  const key = `${keyPrefix}:${to}:${id}`;
  const h = await storage.getJSON<Handoff>(key);
  if (storage.delete) await storage.delete(key);
  return h;
}

// ============ Trace 回放 ============
// 把 think/act/reflect 序列序列化并可回放，调试 / 演示都靠它。

export class TraceRecorder {
  private steps: TraceStep[] = [];
  constructor(
    private readonly id = `trace-${Date.now().toString(36)}`,
    private readonly meta?: Record<string, unknown>,
  ) {}

  /** 记录一步（action + 可选结果）。 */
  record(action: Action, result?: unknown): void {
    this.steps.push({
      seq: this.steps.length,
      ts: new Date().toISOString(),
      action,
      ...(result !== undefined ? { result } : {}),
    });
  }

  /** 导出可序列化的 trace（可直接 JSON.stringify 落盘 / 分享）。 */
  dump(): Trace {
    return {
      id: this.id,
      createdAt: this.steps[0]?.ts ?? new Date().toISOString(),
      steps: [...this.steps],
      ...(this.meta ? { meta: this.meta } : {}),
    };
  }

  /** 从一份 trace 恢复（time-travel 到任意 seq 之前的动作序列）。 */
  static from(trace: Trace): TraceRecorder {
    const r = new TraceRecorder(trace.id, trace.meta);
    r.steps = [...trace.steps];
    return r;
  }

  get length(): number { return this.steps.length; }

  /** 取前 n 步（截断到某次决策，用于回放对比）。 */
  slice(n: number): Trace {
    return { ...this.dump(), steps: this.steps.slice(0, n) };
  }
}

/** 把 trace 渲染成人类可读的回放文本（think/reflect Card + call/answer）。 */
export function renderTrace(trace: Trace): string {
  const lines: string[] = [`# Trace ${trace.id} (${trace.steps.length} steps)`];
  for (const s of trace.steps) {
    const a = s.action as any;
    switch (a.action) {
      case 'think':
        lines.push(`[${s.seq}] 🧠 think: ${a.reasoning?.goal ?? ''}`);
        for (const [p, v] of Object.entries(a.reasoning?.perspectives ?? {})) {
          lines.push(`      · ${p}: ${v}`);
        }
        break;
      case 'call':
        lines.push(`[${s.seq}] 🔧 call: ${a.tool}(${JSON.stringify(a.args)})`);
        break;
      case 'reflect':
        lines.push(`[${s.seq}] 🪞 reflect: ${a.verdict} (confidence=${a.confidence}) · ${a.better_way ?? ''}`);
        break;
      case 'answer':
        lines.push(`[${s.seq}] ✅ answer: ${a.text}`);
        break;
    }
  }
  return lines.join('\n');
}

// ============ ReflectGate 图引擎中间件（P2：把闭环门做成编译期插件） ============
// 语义：节点返回值里带 mutation 标记时，自动挂起 pending；answer 节点前若 pending 未清，
// 驳回回 reflect。图引擎在编译期注入这个拦截器，调用方无需记得手动 afterMutation/onReflect。

export interface MutationMarker {
  /** 节点返回的 patch 里带这个字段即视为「发生了变更」 */
  [mutationKey: string]: unknown;
}

/**
 * 把 ReflectGate 接成 StateGraph 的编译期中间件。
 * 返回一对 beforeNode / beforeAnswer 钩子，供图引擎在节点执行前后调用。
 */
export function reflectMiddleware<S>(
  gate: { afterMutation(): void; onReflect(): void; readonly isPending: boolean },
  opts: { mutationKey?: string; reflectNode?: string } = {},
) {
  const mutationKey = opts.mutationKey ?? '__mutation';
  const reflectNode = opts.reflectNode ?? 'reflect';
  return {
    /** 节点执行后：带 mutation 标记则挂起闭环门 */
    afterNode(nodeName: string, patch: unknown): void {
      if (nodeName === reflectNode) { gate.onReflect(); return; }
      if (patch && typeof patch === 'object' && (patch as any)[mutationKey]) gate.afterMutation();
    },
    /** 进入 answer 前：若闭环门未清，返回应跳转到的节点名；否则 null 表示放行 */
    beforeAnswer(nodeName: string): string | null {
      if (nodeName === 'answer' && gate.isPending) return reflectNode;
      return null;
    },
  };
}
