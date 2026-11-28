// @mox/agent-core · 核心类型与运行时抽象接口
// 设计原则：核心不依赖任何平台（Cloudflare / Node / Vercel 等），所有外部依赖通过接口注入。

// ============ 元认知动作协议 ============
// 任何自主 Agent 都能复用这套结构化动作：think 外显推理、reflect 执行后自检、
// call 调工具、answer 收尾。引擎（流式循环）负责按这些动作驱动，并把 think/reflect
// 渲染成人类可读的「推理卡 / 自检卡」。

export type ActionType = 'think' | 'reflect' | 'call' | 'answer';

// 视角：强制 Agent 从多个立场交叉检视一次决策。
// 通用化：不再把四个中文业务视角写死进类型与校验，改为 string，由接入方按场景注入。
// 默认建议集见 metacognition.ts 的 DEFAULT_PERSPECTIVES（决策者/用户/安全/成本），
// 代码 Agent 可换成 正确性/性能/可读性/破坏性，科研 Agent 可换成 统计严谨性/可复现性/隐私/算力。
export type Perspective = string;

/** 默认建议视角集（仅作提示/默认值，不参与强制校验；见 metacognition.ts） */
export const DEFAULT_PERSPECTIVES: readonly string[] = ['决策者', '用户', '安全', '成本'];

export interface ThinkReasoning {
  goal: string;
  assumptions: string[];
  checks: string[];
  /** 键为视角名，值为该视角下的检视结论；视角名由调用方决定 */
  perspectives: Record<string, string>;
}

export interface ThinkAction {
  action: 'think';
  reasoning: ThinkReasoning;
  text?: string;
}

/** 默认建议的反思结论集（仅作提示，不限制取值；英文/其他语言可直接用字符串） */
export const DEFAULT_REFLECT_VERDICTS: readonly string[] = ['可行', '需改', '放弃'];
export type ReflectVerdict = string;

export interface ReflectAction {
  action: 'reflect';
  verdict: ReflectVerdict;
  side_effects: string[];
  better_way: string;
  confidence: number; // 0..1
}

export interface CallAction {
  action: 'call';
  tool: string;
  args: Record<string, any>;
  why?: string;
}

export interface AnswerAction {
  action: 'answer';
  text: string;
  why?: string;
}

export type Action = ThinkAction | ReflectAction | CallAction | AnswerAction;

// ============ 运行时抽象（注入式，平台无关） ============

// 键值存储：护栏的「单日熔断额度」「影子模式开关」都存这里。任何 KV / 数据库都能实现。
export interface Storage {
  getJSON<T = unknown>(key: string): Promise<T | null>;
  setJSON(key: string, value: unknown): Promise<void>;
  /**
   * 可选：原子「比较并交换」（CAS）。仅当当前值在 JSON 语义上等于 expected 时，
   * 才写入 next，返回是否成功。内置三个适配器均已实现。
   *
   * 护栏用它把「读额度 → 判断 → 占位」做成原子操作，避免并发请求同时读到
   * 同一个旧额度而一起击穿熔断（见 guardrails.ts 的 claimGateSlot）。
   * 自定义适配器若不实现，护栏会退化为进程内互斥锁（同进程安全，跨进程不保证）。
   * expected 为 null 表示「期望键不存在」。
   */
  compareAndSwapJSON?(key: string, expected: unknown, next: unknown): Promise<boolean>;

  /**
   * 可选：删除一个键。用于手动复位熔断额度、清理过期 checkpoint。
   * 三个内置适配器均已实现；自定义适配器不实现时，相关管理功能会降级为 no-op。
   */
  delete?(key: string): Promise<void>;
  /** 可选：列出（前缀匹配的）键，供枚举历史 run / 手动修剪。 */
  listKeys?(prefix?: string): Promise<string[]>;
}

// 动作执行器：护栏只负责「何时允许 / 何时模拟」，真正的自愈动作由外部执行。
export interface ActionExecutor {
  execute(tool: string, args: Record<string, any>): Promise<{
    ok: boolean;
    summary: string;
    data?: unknown;
    error?: string;
  }>;
}

// 审计日志（可选）：护栏的关键分支（熔断拦截 / 影子模拟）会回调，便于可观测。
export interface ActionLogger {
  log?(level: string, kind: string, action: string, detail: string): void | Promise<void>;
}

// ============ 通用化策略：按类别分级（替代硬编码业务工具名） ============

/** 工具类别——跨所有业务场景通用，接入方按工具的元数据归类，而非按工具名字符串匹配。 */
export type ToolCategory = 'readonly' | 'write' | 'destructive' | 'network' | 'exec';

/** 分类→风险级 的默认策略（readonly 自动放行、write 中危、destructive/exec 高危、network 中危）。 */
export const DEFAULT_CATEGORY_POLICY: Record<ToolCategory, 'low' | 'mid' | 'high'> = {
  readonly: 'low', write: 'mid', destructive: 'high', network: 'mid', exec: 'high',
};

/** 分类策略可覆盖：接入方只覆盖自己关心的类别，其余走默认。 */
export type CategoryPolicy = Partial<Record<ToolCategory, 'low' | 'mid' | 'high'>>;

// ============ 多维配额 / 预算护栏 ============

/** 多维闸：从单一「全局每日次数」扩到 Agent 级 / 工具级 / 预算级 / 失败退避。 */
export interface QuotaLimits {
  /** 全局每日自动变更次数上限（默认 30） */
  globalDaily?: number;
  /** 每工具每日独立配额：tool -> 次数 */
  perToolDaily?: Record<string, number>;
  /** 单 run 最大步数（治「原地打转」死循环） */
  maxStepsPerRun?: number;
  /** 单 run 最大 token（防烧钱；由接入方在调用处累计并传入） */
  maxTokensPerRun?: number;
  /** 全局累计 token 上限（跨 run，防长期烧钱） */
  maxTokensTotal?: number;
  /** 同一工具连续失败 N 次后自动熔断 M 分钟 */
  maxConsecutiveFailures?: number;
  /** 连续失败熔断时长（分钟），默认 5 */
  failureBackoffMinutes?: number;
  /** 滑动窗口：windowMinutes 分钟内最多 windowMax 次（补午夜边界突刺） */
  windowMinutes?: number;
  windowMax?: number;
}

// ============ 脱敏中间件 ============

/** 出站过滤规则：密钥 / PII 在动作参数与日志落盘前脱敏。 */
export interface RedactRule {
  /** 匹配的键名（正则），如 /pass(word)?|token|secret|api[-_]?key/i */
  key?: RegExp;
  /** 匹配的字符串值（正则），如手机号 / 邮箱 / 私钥 */
  value?: RegExp;
  /** 替换文本，默认 '[REDACTED]' */
  replacement?: string;
}

export const DEFAULT_REDACT_RULES: RedactRule[] = [
  { key: /(pass(word)?|token|secret|api[-_]?key|auth|credential|cookie|authorization)/i },
  { value: /(-----BEGIN [A-Z ]*PRIVATE KEY-----)/ },
  { value: /\b1[3-9]\d{9}\b/ },                       // 中国大陆手机号
  { value: /\b[\w.+-]+@[\w-]+\.[\w.]+\b/ },           // 邮箱
];

// ============ 多 Agent 交接 ============

/** 子任务委派 / 接力载荷：一个 Agent 把未竟任务交给另一个 Agent。 */
export interface Handoff {
  /** 接收方 Agent 标识 */
  to: string;
  /** 交接原因 / 上下文摘要 */
  reason: string;
  /** 结构化任务载荷 */
  payload: unknown;
  /** 已完成步骤（供接收方续跑，避免重复） */
  completedSteps?: string[];
  /** 剩余待办 */
  remaining?: string[];
  /** 交接时间戳 */
  at?: string;
}

// ============ Trace 回放 ============

/** 一条 think/act/reflect 序列，可序列化并回放（调试 / 演示）。 */
export interface TraceStep {
  seq: number;
  ts: string;
  action: Action;
  /** 该动作执行的结果摘要（可选） */
  result?: unknown;
}

export interface Trace {
  id: string;
  createdAt: string;
  steps: TraceStep[];
  meta?: Record<string, unknown>;
}
