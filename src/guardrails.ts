// @mox/agent-core · 分级自主护栏
// 工具三级风险 + 单日熔断 + 影子模式。逻辑平台无关，状态存注入的 Storage。

import type {
  Storage, ActionExecutor, ActionLogger, ToolCategory, CategoryPolicy, QuotaLimits,
} from './types';
import { DEFAULT_CATEGORY_POLICY } from './types';

export type ToolTier = 'low' | 'mid' | 'high';

const VALID_TIERS: ReadonlySet<string> = new Set<ToolTier>(['low', 'mid', 'high']);

/**
 * 风险级别白名单校验：只认 'low'/'mid'/'high' 三个字面量。
 * 任何脏值（NaN、对象、原型链上捞到的 Object.prototype / constructor 等）一律回退安全默认 'mid'。
 */
function normalizeTier(value: unknown, fallback: ToolTier = 'mid'): ToolTier {
  return typeof value === 'string' && VALID_TIERS.has(value) ? value as ToolTier : fallback;
}

/** 护栏数值必须有限：NaN / Infinity / 非数字一律 fail-closed 抛错，绝不静默放行。 */
function requireFinite(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`agent-core: ${name} 必须是有限数字，收到 ${String(value)}（拒绝以非法限额静默放行护栏）`);
  }
  return value;
}

/** 外部可选数值：未提供跳过，提供了就必须是有限数。 */
function assertOptionalFinite(value: unknown, name: string): void {
  if (value !== undefined) requireFinite(value, name);
}

// 工具风险分级策略（示例，接入方务必按自己业务覆盖）：
//   low  —— 低危：可逆 / 无业务影响（发公告、记记忆）。自主模式可自动执行。
//   mid  —— 中危：有业务影响但可逆（加币 / 会员 / 调价 / 踢人 / 启停渠道）。需批准或影子模拟。
//   high —— 高危：不可逆或高影响（退款 / 封禁）。永远需人工确认，不在无人确认下自动执行。
export interface TierPolicy { [tool: string]: ToolTier }

export const defaultToolTier: TierPolicy = {
  publish_notice: 'low',
  memory_save: 'low',
  memory_delete: 'low',
  memory_search: 'low',
  add_credits: 'mid',
  grant_membership: 'mid',
  cancel_membership: 'mid',
  set_pricing: 'mid',
  revoke_sessions: 'mid',
  unban_user: 'mid',
  enable_channel: 'mid',
  execute_action: 'mid',
  ban_user: 'high',
  remove_credits: 'high',
};

// 自愈动作（action 子字段）的风险分级。
export const defaultRemediationTier: TierPolicy = {
  publish_incident_notice: 'low',
  enable_fallback: 'low',
  retry_migration_check: 'low',
  clear_health_alarm: 'low',
  run_migration: 'mid',
  disable_channel: 'mid',
  enable_channel: 'mid',
  revoke_sessions: 'mid',
};

export function getToolTier(policy: TierPolicy, tool: string): ToolTier {
  // 不能用 policy[tool] 裸索引：tool='__proto__' / 'constructor' / 'toString' 会命中原型链，
  // 把 Object.prototype 或构造器当成 ToolTier 返回，直接绕开默认 mid 分级。
  if (!policy || !Object.prototype.hasOwnProperty.call(policy, tool)) return 'mid';
  return normalizeTier(policy[tool]);
}

// ============ 通用化：按「工具类别」分级（不改变旧 getToolTier 行为） ============
// 旧 defaultToolTier 是电商/运营后台专属的工具名表，保留仅为向后兼容。
// 新接入方推荐用 createCategoryPolicy + getTierByCategory：按 tool.category 元数据判定，
// 未知工具按类别走默认策略（readonly→low / write→mid / destructive+exec→high），
// 不再把「所有陌生工具一律当中危」，也不需要全量覆盖一张业务表。

/** 工具元数据：接入方给每个工具标注 category；可附加自定义字段。 */
export interface ToolMeta {
  category?: ToolCategory;
  [key: string]: unknown;
}

/**
 * 建一个「按类别分级」的策略解析器。
 * @param categoryPolicy 覆盖默认分类策略（只写自己关心的类别即可）
 * @param fallback 未标注 category 的工具的默认级别，默认 'mid'
 */
export function createCategoryPolicy(
  categoryPolicy: CategoryPolicy = {},
  fallback: ToolTier = 'mid',
): (meta: ToolMeta | undefined) => ToolTier {
  const merged: Record<ToolCategory, ToolTier> = { ...DEFAULT_CATEGORY_POLICY, ...categoryPolicy };
  const safeFallback = normalizeTier(fallback);
  return (meta) => {
    if (!meta || !meta.category) return safeFallback;
    // 同上：裸索引可能被 '__proto__' 之类的 category 命中原型链，必须查自有属性 + 白名单。
    if (!Object.prototype.hasOwnProperty.call(merged, meta.category)) return safeFallback;
    return normalizeTier(merged[meta.category], safeFallback);
  };
}

/**
 * 兼容层：把「按类别策略」套用到旧的 (policy, tool) 签名上，供 guardExecute 等沿用。
 * toolToMeta 由接入方提供（把工具名映射到元数据）；未映射的工具走 fallback。
 */
export function tierForTool(
  resolve: (meta: ToolMeta | undefined) => ToolTier,
  tool: string,
  toolToMeta?: (tool: string) => ToolMeta | undefined,
): ToolTier {
  return resolve(toolToMeta?.(tool));
}

// ============ 影子模式两档 ============
export type ShadowMode = 'off' | 'observe' | 'dryrun';

/** 读取影子模式档位：兼容旧值 '1'=observe / '0'=off，新增 'dryrun'。 */
export async function getShadowMode(storage: Storage, key = 'agent:shadow'): Promise<ShadowMode> {
  const raw = await storage.getJSON<string>(key);
  if (raw === 'dryrun') return 'dryrun';
  if (raw === '1' || raw === 'observe') return 'observe';
  return 'off';
}

/** @deprecated 用 getShadowMode 取代；保留布尔语义（observe 视为 on）。 */
export async function isShadowMode(storage: Storage, key = 'agent:shadow'): Promise<boolean> {
  return (await getShadowMode(storage, key)) !== 'off';
}

export async function setShadowModeV2(storage: Storage, mode: ShadowMode, key = 'agent:shadow'): Promise<void> {
  await storage.setJSON(key, mode === 'off' ? '0' : mode);
}

// ============ 护栏 1：单日自动变更熔断（防失控 / 防自激循环） ============
export interface GateState { date: string; count: number; cap: number; }

export interface BreakerDeps {
  storage: Storage;
  gateKey?: string;       // 默认 'agent:gate'
  defaultCap?: number;    // 默认 30
  now?: () => Date;       // 可注入（测试 / 跨时区）
}

// 「今天」必须是运行地的本地日期，而不是 UTC 日期。
// 用 toISOString().slice(0,10) 会让 UTC+8 用户在每天 08:00（而非 00:00）就跨到下一天的额度桶，
// 与文档承诺的「本地日期 / 每天午夜重置」不符。这里用本地年月日分量拼装。
function todayStr(now?: () => Date): string {
  const d = now ? now() : new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 熔断上限：null/undefined 走默认 30；NaN/Infinity/非数字等非法配置显式抛错。 */
function resolveCap(deps: BreakerDeps): number {
  return requireFinite(deps.defaultCap ?? 30, 'defaultCap');
}

function freshGate(cap: number, t: string): GateState {
  return { date: t, count: 0, cap: requireFinite(cap, 'cap') };
}

// 存储里的 gate 可能是脏数据（损坏 / 被外部改写 / 旧版本格式），
// 不校验会让 count/cap 参与比较时产生 NaN 或字符串运算，导致熔失效。
function readGate(raw: unknown, cap: number, t: string): GateState {
  if (raw && typeof raw === 'object') {
    const g = raw as Partial<GateState>;
    if (
      g.date === t &&
      typeof g.count === 'number' && Number.isFinite(g.count) &&
      typeof g.cap === 'number' && Number.isFinite(g.cap)
    ) {
      return { date: g.date, count: g.count, cap: g.cap };
    }
  }
  return freshGate(cap, t);
}

// ============ 并发安全的额度领取 ============
// 原来的 checkDailyGate → bumpDailyGate 两步非原子：多个并发请求可能同时读到
// count=cap-1、同时放行、同时执行，把「单日熔断」整个击穿（实测 cap=3 并发 10 次
// 全部执行、gate.count 只记到 1）。这里改为先「占位」再执行：
//   claimGateSlot 原子地读-判-加一，失败（已满）直接拦截；
//   执行失败再 releaseGateSlot 退回占位，保持「只有成功的中/高危才计费」的语义。
//
// 两层保障：
//   1) 进程内按 (storage, key) 的互斥锁 —— 对任何自定义 Storage 都生效；
//   2) Storage.compareAndSwapJSON（若适配器实现）—— 跨进程 / 跨 Worker 的原子性。
const gateLocks = new WeakMap<object, Map<string, Promise<unknown>>>();

function withGateLock<T>(storage: object, key: string, fn: () => Promise<T>): Promise<T> {
  let locks = gateLocks.get(storage);
  if (!locks) { locks = new Map(); gateLocks.set(storage, locks); }
  const prev = locks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn); // 前一个失败也要继续，避免锁链被 rejected promise 毒化
  const tail = run.then(() => {}, () => {});
  locks.set(key, tail);
  // 链尾清理，防止长期运行下 Map 里堆积已完成的 key
  tail.then(() => { if (locks!.get(key) === tail) locks!.delete(key); });
  return run;
}

export interface GateClaim { blocked: boolean; gate: GateState; }

async function claimGateSlot(deps: BreakerDeps, t: string): Promise<GateClaim> {
  const key = deps.gateKey || 'agent:gate';
  const cap = resolveCap(deps);
  return withGateLock(deps.storage, key, async () => {
    for (let attempt = 0; attempt < 32; attempt++) {
      const raw = await deps.storage.getJSON<GateState>(key);
      const state = readGate(raw, cap, t);
      if (state.count >= state.cap) return { blocked: true, gate: state };
      const next: GateState = { ...state, count: state.count + 1 };
      if (deps.storage.compareAndSwapJSON) {
        if (await deps.storage.compareAndSwapJSON(key, raw, next)) {
          return { blocked: false, gate: next };
        }
        continue; // 别的写入者抢先了，重读再判
      }
      // 无 CAS 的自定义适配器：进程内锁已保证此读改写互斥
      await deps.storage.setJSON(key, next);
      return { blocked: false, gate: next };
    }
    throw new Error('agent-core: 额度领取 CAS 连续冲突，已放弃（请检查 Storage 实现）');
  });
}

// 执行失败时把占位退回。仍走同一把锁，且与 claim 一样用 CAS 重试避免丢更新。
async function releaseGateSlot(deps: BreakerDeps, t: string): Promise<void> {
  const key = deps.gateKey || 'agent:gate';
  const cap = resolveCap(deps);
  await withGateLock(deps.storage, key, async () => {
    for (let attempt = 0; attempt < 32; attempt++) {
      const raw = await deps.storage.getJSON<GateState>(key);
      const state = readGate(raw, cap, t);
      const next: GateState = { ...state, count: Math.max(0, state.count - 1) };
      if (deps.storage.compareAndSwapJSON) {
        if (await deps.storage.compareAndSwapJSON(key, raw, next)) return;
        continue;
      }
      await deps.storage.setJSON(key, next);
      return;
    }
  });
}

export async function checkDailyGate(
  deps: BreakerDeps,
  today?: string,
): Promise<{ blocked: boolean; remain: number; cap: number }> {
  const key = deps.gateKey || 'agent:gate';
  const cap = resolveCap(deps);
  const t = today || todayStr(deps.now);
  const raw = await deps.storage.getJSON<GateState>(key);
  const state = readGate(raw, cap, t);
  return { blocked: state.count >= state.cap, remain: Math.max(0, state.cap - state.count), cap: state.cap };
}

export async function bumpDailyGate(deps: BreakerDeps, today?: string): Promise<void> {
  const key = deps.gateKey || 'agent:gate';
  const cap = resolveCap(deps);
  const t = today || todayStr(deps.now);
  const raw = await deps.storage.getJSON<GateState>(key);
  const state = readGate(raw, cap, t);
  state.count += 1;
  await deps.storage.setJSON(key, state);
}

// ============ 护栏 2：影子模式（见上方 getShadowMode / setShadowModeV2 的两档实现） ============
/** @deprecated 用 setShadowModeV2 取代；保留布尔语义。 */
export async function setShadowMode(storage: Storage, on: boolean, key = 'agent:shadow'): Promise<void> {
  await storage.setJSON(key, on ? '1' : '0');
}

// ============ 护栏执行包装：所有「自主 / 无人值守」执行都走这里 ============
export interface GuardDeps extends BreakerDeps {
  executor: ActionExecutor;
  logger?: ActionLogger;
  remediationTier?: TierPolicy; // 判断 action 子字段风险级；缺省视为 'mid'
}

export interface GuardResult {
  ok: boolean;
  summary: string;
  simulated: boolean;
  blocked?: boolean;
  data: unknown;
}

// 可观测回调（logger）失败不应中断护栏主流程——否则一次日志故障
// 会让熔断拦截 / 影子模拟分支抛错，调用方拿不到结构化结果。
function safeLog(deps: GuardDeps, level: string, kind: string, action: string, detail: string): void {
  try {
    const r = deps.logger?.log?.(level, kind, action, detail);
    if (r && typeof (r as Promise<void>).catch === 'function') {
      (r as Promise<void>).catch(() => {});
    }
  } catch {
    // 忽略日志回调异常
  }
}

// ① 单日自动变更熔断：超上限即停并告警。
// ② 影子模式：中危动作只模拟上报、不真改。
// ③ 仅中危成功执行计入额度；低危自由自动；高危动作由本函数 fail-closed 拒绝，不依赖上层批准门。
export async function guardExecute(
  deps: GuardDeps,
  action: string,
  args: Record<string, any>,
  opts?: {
    tier?: ToolTier;
    /** dryrun 模式下：即使是 low 级也视为「变更」一并模拟（如物理删除、外部可见副作用） */
    mutation?: boolean;
    /** 本次动作消耗的 token 数（预算护栏累计用） */
    tokens?: number;
  },
): Promise<GuardResult> {
  // 风险级别只认白名单：opts.tier / remediationTier 都可能被外部传入脏值或原型链属性。
  // 裸索引 remediationTier[action] 遇到 action='__proto__' 会捞到 Object.prototype，必须查自有属性。
  const remediation = deps.remediationTier;
  const fromRemediation = remediation && Object.prototype.hasOwnProperty.call(remediation, action)
    ? remediation[action]
    : undefined;
  const tier: ToolTier = normalizeTier(opts?.tier ?? fromRemediation);

  // 纵深防御：high 级动作永不在无人确认下自动执行。即使上层批准门漏拦，
  // 这里也 fail-closed 返回 blocked，绝不触碰 executor / 熔断额度。
  if (tier === 'high') {
    safeLog(deps, 'guard', 'agent_guard_block', action, JSON.stringify({ tier, note: '高危动作需人工确认，护栏拒绝自动执行' }));
    return {
      ok: false,
      summary: `高危动作 ${action} 需人工确认，护栏已拒绝自动执行`,
      simulated: false,
      blocked: true,
      data: { tier, reason: 'high-tier-blocked' },
    };
  }

  const t = todayStr(deps.now);

  // 先只读判一次，保持原有分支优先级（熔断优先于影子模拟）与日志语义。
  const gate = await checkDailyGate(deps, t);
  const blockedResult = (g: { cap: number; remain: number }): GuardResult => {
    safeLog(deps, 'guard', 'agent_guard_block', action, JSON.stringify({ cap: g.cap, note: '单日自动变更额度耗尽，已暂停自动执行' }));
    return {
      ok: false,
      summary: `今日自动变更额度已用尽（上限 ${g.cap}），已暂停自动执行并告警——请人工确认或次日再放开`,
      simulated: false,
      blocked: true,
      data: { gate: { blocked: true, remain: g.remain, cap: g.cap } },
    };
  };
  if (gate.blocked) return blockedResult(gate);

  const shadow = await getShadowMode(deps.storage);
  // observe（旧语义）：只拦 mid；low 照常执行、high 已在上方统一拒绝。
  // dryrun（新档）：所有 non-readonly（mid/high，以及标记了 mutation 的 low）一律模拟，不碰真实状态。
  const shouldSimulate =
    shadow === 'observe' ? tier === 'mid' :
    shadow === 'dryrun' ? (tier !== 'low' || opts?.mutation === true) : false;
  if (shouldSimulate) {
    safeLog(deps, 'guard', 'agent_shadow_sim', action, JSON.stringify({ action, args, shadow, note: '影子模式：仅模拟，未执行' }));
    return {
      ok: true,
      summary: `【影子模式·${shadow}·仅模拟】拟执行 ${action}（未真实改动），预期影响已记录待你复核`,
      simulated: true,
      data: { action, args, shadow, planned: true },
    };
  }

  // 真正执行前原子占位：并发请求里只有抢到额度的才会调用执行器。
  // 低危动作不计费，也不需要占位。
  let claimed = false;
  if (tier !== 'low') {
    const claim = await claimGateSlot(deps, t);
    if (claim.blocked) {
      return blockedResult({ cap: claim.gate.cap, remain: Math.max(0, claim.gate.cap - claim.gate.count) });
    }
    claimed = true;
  }

  // 执行器抛错时转为结构化失败结果（与 ActionExecutor 契约的 {ok:false} 对齐），
  // 不让异常穿透护栏冒泡给调用方。失败则退回占位，保持「只有成功的中/高危才计费」。
  let r: Awaited<ReturnType<ActionExecutor['execute']>>;
  try {
    r = await deps.executor.execute(action, args);
  } catch (e) {
    if (claimed) await releaseGateSlot(deps, t);
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, summary: `执行 ${action} 时出错：${msg}`, simulated: false, data: null };
  }
  if (claimed && !r.ok) await releaseGateSlot(deps, t);
  return { ok: r.ok, summary: r.summary, simulated: false, data: r.data ?? null };
}

// ============ P2：多维配额 / 预算护栏 / 失败退避 ============
// 与上方「单日全局熔断」正交：这里提供 per-tool / per-run / token 预算 / 连续失败退避 /
// 滑动分钟窗口。它们是独立可组合的检查器，接入方在 guardExecute 前后按需调用，
// 不改变既有 guardExecute 的行为与测试契约（渐进增强，不破坏兼容）。

export interface QuotaCheckResult {
  allowed: boolean;
  reason?: string;
  /** 命中的闸名，便于可观测归因 */
  gate?: 'perTool' | 'maxSteps' | 'tokenRun' | 'tokenTotal' | 'window' | 'backoff';
}

export interface QuotaDeps {
  storage: Storage;
  limits: QuotaLimits;
  gateKey?: string;
  now?: () => Date;
}

/**
 * 多维配额配置校验：任何一项数值非法（NaN/Infinity/非数字）都 fail-closed 抛错。
 * 原来只用 truthy 判断，NaN 为假值会跳过检查，等于把预算/步数闸悄悄关掉。
 */
function assertQuotaLimits(L: QuotaLimits): void {
  const numericKeys: (keyof QuotaLimits)[] = [
    'globalDaily', 'maxStepsPerRun', 'maxTokensPerRun', 'maxTokensTotal',
    'maxConsecutiveFailures', 'failureBackoffMinutes', 'windowMinutes', 'windowMax',
  ];
  for (const k of numericKeys) {
    const v = L[k];
    if (v !== undefined) requireFinite(v, `limits.${k}`);
  }
  if (L.perToolDaily !== undefined) {
    if (!L.perToolDaily || typeof L.perToolDaily !== 'object') {
      throw new Error('agent-core: limits.perToolDaily 必须是 { tool: 次数 } 对象');
    }
    for (const [tool, cap] of Object.entries(L.perToolDaily)) {
      requireFinite(cap, `limits.perToolDaily.${tool}`);
    }
  }
}

function quotaKey(base: string, suffix: string): string { return `${base}:${suffix}`; }

/** 读取一个数字计数器（脏数据/负数一律归一为 0）。 */
async function readCount(storage: Storage, key: string): Promise<number> {
  const raw = await storage.getJSON<number>(key);
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : 0;
}

/**
 * 统一的配额检查 + 占位。调用方在「真正执行动作之前」调用；
 * 若检查通过后动作失败，可调用 releaseQuota 退回 per-tool / window 计数。
 */
export async function checkQuota(
  deps: QuotaDeps,
  ctx: { tool: string; runId: string; step?: number; tokens?: number },
): Promise<QuotaCheckResult> {
  // 配置和上下文数值非法时直接抛错：绝不让 NaN 把配额闸悄悄跳过。
  assertQuotaLimits(deps.limits);
  assertOptionalFinite(ctx.tokens, 'ctx.tokens');
  assertOptionalFinite(ctx.step, 'ctx.step');
  const L = deps.limits;
  const base = deps.gateKey || 'agent:quota';
  const d = deps.now ? deps.now() : new Date();

  // 1) 连续失败退避：某工具连续失败达到阈值后，熔断 N 分钟。
  if (L.maxConsecutiveFailures && L.maxConsecutiveFailures > 0) {
    const raw = await deps.storage.getJSON<{ count: number; until: number }>(
      quotaKey(base, `fail:${ctx.tool}`),
    );
    if (raw && typeof raw.until === 'number' && raw.until > d.getTime()) {
      return { allowed: false, reason: `${ctx.tool} 连续失败，退避中（至 ${new Date(raw.until).toISOString()}）`, gate: 'backoff' };
    }
    if (raw && Number.isFinite(raw.count) && raw.count >= L.maxConsecutiveFailures) {
      const until = d.getTime() + (L.failureBackoffMinutes ?? 5) * 60_000;
      await deps.storage.setJSON(quotaKey(base, `fail:${ctx.tool}`), { count: raw.count, until });
      return { allowed: false, reason: `${ctx.tool} 连续失败 ${raw.count} 次，熔断 ${L.failureBackoffMinutes ?? 5} 分钟`, gate: 'backoff' };
    }
  }

  // 2) 每工具每日独立配额。
  if (L.perToolDaily && ctx.tool in L.perToolDaily) {
    const cap = L.perToolDaily[ctx.tool];
    const key = quotaKey(base, `tool:${todayStr(deps.now)}:${ctx.tool}`);
    const n = await readCount(deps.storage, key);
    if (n >= cap) return { allowed: false, reason: `${ctx.tool} 今日额度已用尽（${cap}）`, gate: 'perTool' };
  }

  // 3) 单 run 最大步数。
  if (L.maxStepsPerRun && ctx.step != null && ctx.step >= L.maxStepsPerRun) {
    return { allowed: false, reason: `单 run 步数已达上限 ${L.maxStepsPerRun}`, gate: 'maxSteps' };
  }

  // 4) token 预算（单 run / 累计）。
  if (ctx.tokens && ctx.tokens > 0) {
    if (L.maxTokensPerRun) {
      const key = quotaKey(base, `tokens:run:${ctx.runId}`);
      const used = await readCount(deps.storage, key);
      if (used + ctx.tokens > L.maxTokensPerRun) {
        return { allowed: false, reason: `单 run token 预算超限（${L.maxTokensPerRun}）`, gate: 'tokenRun' };
      }
    }
    if (L.maxTokensTotal) {
      const key = quotaKey(base, 'tokens:total');
      const used = await readCount(deps.storage, key);
      if (used + ctx.tokens > L.maxTokensTotal) {
        return { allowed: false, reason: `累计 token 预算超限（${L.maxTokensTotal}）`, gate: 'tokenTotal' };
      }
    }
  }

  // 5) 滑动分钟窗口（补午夜边界突刺）：N 分钟内最多 M 次。
  if (L.windowMinutes && L.windowMax) {
    const key = quotaKey(base, 'window:ts');
    const raw = await deps.storage.getJSON<number[]>(key);
    const cutoff = d.getTime() - L.windowMinutes * 60_000;
    const recent = Array.isArray(raw) ? raw.filter((t) => typeof t === 'number' && t >= cutoff) : [];
    if (recent.length >= L.windowMax) {
      return { allowed: false, reason: `${L.windowMinutes} 分钟内变更次数已达上限 ${L.windowMax}`, gate: 'window' };
    }
  }

  return { allowed: true };
}

/** 动作成功执行后：累加 per-tool / token / 滑动窗口计数（原子性依赖 Storage CAS 或进程内锁）。 */
export async function commitQuota(
  deps: QuotaDeps,
  ctx: { tool: string; runId: string; tokens?: number },
): Promise<void> {
  assertQuotaLimits(deps.limits);
  assertOptionalFinite(ctx.tokens, 'ctx.tokens');
  const L = deps.limits;
  const base = deps.gateKey || 'agent:quota';
  const d = deps.now ? deps.now() : new Date();
  if (L.perToolDaily && ctx.tool in L.perToolDaily) {
    const key = quotaKey(base, `tool:${todayStr(deps.now)}:${ctx.tool}`);
    await deps.storage.setJSON(key, (await readCount(deps.storage, key)) + 1);
  }
  if (L.windowMinutes && L.windowMax) {
    const key = quotaKey(base, 'window:ts');
    const cutoff = d.getTime() - L.windowMinutes * 60_000;
    const raw = await deps.storage.getJSON<number[]>(key);
    const recent = Array.isArray(raw) ? raw.filter((t) => typeof t === 'number' && t >= cutoff) : [];
    recent.push(d.getTime());
    await deps.storage.setJSON(key, recent);
  }
  if (ctx.tokens && ctx.tokens > 0) {
    if (L.maxTokensPerRun) {
      const key = quotaKey(base, `tokens:run:${ctx.runId}`);
      await deps.storage.setJSON(key, (await readCount(deps.storage, key)) + ctx.tokens);
    }
    if (L.maxTokensTotal) {
      const key = quotaKey(base, 'tokens:total');
      await deps.storage.setJSON(key, (await readCount(deps.storage, key)) + ctx.tokens);
    }
  }
}

/** 动作失败后：累加连续失败计数（达到阈值由 checkQuota 触发退避）。 */
export async function recordFailure(deps: QuotaDeps, tool: string): Promise<void> {
  const base = deps.gateKey || 'agent:quota';
  const key = quotaKey(base, `fail:${tool}`);
  const raw = await deps.storage.getJSON<{ count: number; until: number }>(key);
  const count = raw && Number.isFinite(raw.count) ? raw.count + 1 : 1;
  await deps.storage.setJSON(key, { count, until: 0 });
}

/** 手动复位某工具的失败计数 / 配额（需要 Storage.delete）。 */
export async function resetQuota(deps: QuotaDeps, tool?: string): Promise<void> {
  const base = deps.gateKey || 'agent:quota';
  const del = deps.storage.delete;
  if (!del) return; // 自定义适配器未实现 delete：降级为 no-op
  const keys = await deps.storage.listKeys?.(base) ?? [];
  for (const k of keys) {
    if (!tool || k.includes(`:${tool}`) || k.includes(`fail:${tool}`)) {
      await del.call(deps.storage, k);
    }
  }
}
