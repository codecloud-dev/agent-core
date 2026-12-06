// @mox/agent-core · 元认知引擎
// 把「思考链 + 执行后自检」做成真实可复用的协议，而不是一句提示词。

import type { Action, ThinkAction, ReflectAction, ThinkReasoning, Perspective } from './types';
import { DEFAULT_PERSPECTIVES } from './types';

// 归一化模型输出为「动作数组」：兼容「单个动作对象」与「一次吐多个动作的 JSON 数组」。
// 模型偶尔把 think 与随后的 call 打包成 [{think},{call}]；不支持数组会让数组整体
// 既非已知 action 也非原子对象，落入兜底吞掉后续动作（如 call），导致「只思考不干事」。
// 空 / 非法输入返回 []（交给引擎走兜底）。
const VALID_ACTIONS = new Set<Action['action']>(['think', 'reflect', 'call', 'answer']);

function isActionLike(a: unknown): a is Action {
  return !!a && typeof a === 'object' && VALID_ACTIONS.has((a as { action?: unknown }).action as Action['action']);
}

export function normalizeActions(parsed: unknown): Action[] {
  if (parsed == null) return [];
  if (Array.isArray(parsed)) return parsed.filter(isActionLike);
  if (typeof parsed === 'object') return isActionLike(parsed) ? [parsed as Action] : [];
  return [];
}

// 默认视角集：仅作建议/默认校验清单，不再是类型系统里的硬编码联合。
// 接入方传自定义视角列表给 missingPerspectives / buildThinkSkeleton 即可覆盖。
export const PERSPECTIVES: string[] = [...DEFAULT_PERSPECTIVES];

// 构造 think 动作（带四视角推理骨架）。
export function buildThink(reasoning: ThinkReasoning, text?: string): ThinkAction {
  return { action: 'think', reasoning, ...(text ? { text } : {}) };
}

// 构造 reflect 动作（执行后自检）。confidence 自动夹紧到 0..1。
export function buildReflect(input: {
  verdict: ReflectAction['verdict'];
  side_effects?: string[];
  better_way?: string;
  confidence: number;
}): ReflectAction {
  return {
    action: 'reflect',
    verdict: input.verdict,
    side_effects: input.side_effects ?? [],
    better_way: input.better_way ?? '',
    confidence: Math.max(0, Math.min(1, input.confidence)),
  };
}

export function isThink(a: unknown): a is ThinkAction {
  return !!a && typeof a === 'object' && (a as any).action === 'think' && !!(a as any).reasoning;
}

export function isReflect(a: unknown): a is ReflectAction {
  return !!a && typeof a === 'object' && (a as any).action === 'reflect';
}

// 校验视角是否齐全（缺视角说明元认知没跑满，可用于引擎级把关）。
// 第二参数可注入「本次要求的视角列表」：不传则用默认四视角（向后兼容），
// 传 [] 表示不校验（返回 []），传自定义列表则按自定义视角校验。
export function missingPerspectives(
  r: ThinkReasoning | undefined,
  required: readonly string[] = PERSPECTIVES,
): string[] {
  if (required.length === 0) return [];
  if (!r || !r.perspectives) return [...required];
  return required.filter((p) => !r.perspectives[p] || !String(r.perspectives[p]).trim());
}

/** 构造一个「空视角骨架」，键来自传入视角列表（默认四视角）。 */
export function emptyPerspectives(required: readonly string[] = PERSPECTIVES): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of required) out[p] = '';
  return out;
}

// 元认知闭环门：变更类动作执行后必须先 reflect 才能收尾。
// 用法（在你的流式循环里）：
//   - 执行 mid/high 工具成功后 gate.afterMutation()
//   - 收到 reflect 动作时 gate.onReflect()
//   - 准备 answer 前若 gate.isPending → 驳回重做（闭环规则：先自检，再收尾）
export class ReflectGate {
  private pending = false;
  afterMutation(): void { this.pending = true; }
  onReflect(): void { this.pending = false; }
  get isPending(): boolean { return this.pending; }
  reset(): void { this.pending = false; }
}

// 工具风险分级 → 是否算「变更」（需要反思闭环）。低危可逆不算。
export function isMutationTier(tier: 'low' | 'mid' | 'high'): boolean {
  return tier !== 'low';
}

// ============ 断路器：连续失败熔断 + 冷却 + 半开恢复 ============
// 与「单日变更额度」正交：这里只盯连续失败，防止 Agent 对反复失败的动作无脑重试。
// 状态机 closed → open → half-open → closed；纯内存、时钟可注入，不依赖任何平台。

export type BreakerState = 'closed' | 'open' | 'half-open';

export interface CircuitBreakerOptions {
  /** 连续失败多少次后熔断，默认 3 */
  failureThreshold?: number;
  /** 熔断冷却时长（毫秒），默认 60000 */
  cooldownMs?: number;
  /** 半开态需连续成功多少次才恢复闭合，默认 1 */
  halfOpenSuccesses?: number;
  /** 可注入的时间源（毫秒时间戳），用于测试或自定义时钟 */
  now?: () => number;
}

export class CircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly halfOpenSuccesses: number;
  private readonly now: () => number;
  private current: BreakerState = 'closed';
  private consecutiveFailures = 0;
  private consecutiveSuccesses = 0;
  private openedAt = 0;

  constructor(opts: CircuitBreakerOptions = {}) {
    this.failureThreshold = Math.max(1, Math.floor(opts.failureThreshold ?? 3));
    this.cooldownMs = Math.max(0, opts.cooldownMs ?? 60_000);
    this.halfOpenSuccesses = Math.max(1, Math.floor(opts.halfOpenSuccesses ?? 1));
    this.now = opts.now ?? (() => Date.now());
  }

  /** 当前状态；读取时会按需推进冷却结束的 open → half-open。 */
  get state(): BreakerState {
    this.refresh();
    return this.current;
  }

  /** 是否允许一次新尝试。 */
  allow(): boolean {
    this.refresh();
    return this.current !== 'open';
  }

  recordSuccess(): void {
    if (this.current === 'open') return;
    this.consecutiveFailures = 0;
    if (this.current === 'half-open') {
      this.consecutiveSuccesses += 1;
      if (this.consecutiveSuccesses >= this.halfOpenSuccesses) {
        this.current = 'closed';
        this.consecutiveSuccesses = 0;
      }
    }
  }

  recordFailure(): void {
    if (this.current === 'open') return;
    this.consecutiveSuccesses = 0;
    this.consecutiveFailures += 1;
    // 半开态的一次探测失败即重新熔断；闭合态按累计的连续失败数判定。
    if (this.current === 'half-open' || this.consecutiveFailures >= this.failureThreshold) {
      this.current = 'open';
      this.openedAt = this.now();
      this.consecutiveSuccesses = 0;
    }
  }

  reset(): void {
    this.current = 'closed';
    this.consecutiveFailures = 0;
    this.consecutiveSuccesses = 0;
    this.openedAt = 0;
  }

  private refresh(): void {
    if (this.current === 'open' && this.now() - this.openedAt >= this.cooldownMs) {
      this.current = 'half-open';
      this.consecutiveFailures = 0;
      this.consecutiveSuccesses = 0;
    }
  }
}
