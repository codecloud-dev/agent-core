// @mox/agent-core · 可观测性接口。零依赖、平台无关，形状对齐 OpenTelemetry API。
// 默认 no-op；接入方可注入任意 Tracer（包括 @opentelemetry/api 的 tracer），核心不强依赖 SDK。

export type AttributeValue = string | number | boolean | Array<string | number | boolean>;

export interface Attributes {
  [key: string]: AttributeValue;
}

/** 与 OTel SpanStatusCode 兼容：既接受数字枚举，也接受字符串。 */
export type SpanStatusCode = number | 'UNSET' | 'OK' | 'ERROR';

export interface SpanStatus {
  code: SpanStatusCode;
  message?: string;
}

export interface Span {
  setAttribute(key: string, value: AttributeValue): this;
  setAttributes(attributes: Attributes): this;
  addEvent(name: string, attributes?: Attributes): this;
  recordException(exception: unknown, attributes?: Attributes): this;
  setStatus(status: SpanStatus): this;
  end(): void;
  isRecording(): boolean;
}

export interface SpanOptions {
  attributes?: Attributes;
  /** 可选的显式父 span；走 OTel context 传播时可忽略。 */
  parent?: Span;
}

export interface Tracer {
  startSpan(name: string, options?: SpanOptions): Span;
}

export interface Telemetry {
  tracer(name: string, version?: string): Tracer;
}

/** 常用属性键，便于各适配器统一落点。 */
export const SEM = {
  RUN_ID: 'agent.graph.run_id',
  NODE: 'agent.graph.node',
  STEP: 'agent.graph.step',
  STATUS: 'agent.graph.status',
  STEPS: 'agent.graph.steps',
  CHECKPOINT: 'agent.graph.checkpoint_id',
  DURATION_MS: 'agent.graph.duration_ms',
} as const;

class NoopSpan implements Span {
  setAttribute(): this { return this; }
  setAttributes(): this { return this; }
  addEvent(): this { return this; }
  recordException(): this { return this; }
  setStatus(): this { return this; }
  end(): void {}
  isRecording(): boolean { return false; }
}

const NOOP_SPAN = new NoopSpan();

export const noopTracer: Tracer = {
  startSpan: () => NOOP_SPAN,
};

export const noopTelemetry: Telemetry = {
  tracer: () => noopTracer,
};

let globalTelemetry: Telemetry = noopTelemetry;

/** 进程级注入点；传入 undefined 恢复 no-op。 */
export function setGlobalTelemetry(telemetry: Telemetry | undefined): void {
  globalTelemetry = telemetry ?? noopTelemetry;
}

export function getGlobalTelemetry(): Telemetry {
  return globalTelemetry;
}
