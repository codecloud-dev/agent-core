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
