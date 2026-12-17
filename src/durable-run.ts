/**
 * Durable Run Core（2026-12-11）
 *
 * 灵感来自公开 agent harness 的真实需求：一次被接受的提示在进程崩溃后，
 * 必须能恢复为「未开始 / 进行中 / 已完成 / 明确失败」，并且不能重复结算
 * 已经执行过的副作用。这里给出不依赖任何运行时、可单测的最小实现：
 *
 * - append-only 事件流（ToolIntent / ToolResult / Terminal）
 * - intent 先落盘、再执行、result 后落盘
 * - 恢复时按 operation+step+attempt 去重，不重复执行已结算步骤
 */

export type RunStatus = 'pending' | 'running' | 'completed' | 'failed';

export interface DurableEvent {
  seq: number;
  operation: string;
  step: string;
  attempt: number;
  type: 'intent' | 'result' | 'terminal';
  payload?: Record<string, unknown>;
  at: string;
}

export interface ResumeState {
  status: RunStatus;
  pendingSteps: string[];
  settledSteps: string[];
  lastTerminal?: DurableEvent;
}

export interface DurableSink {
  append(event: DurableEvent): void;
  readAll(): DurableEvent[];
}

export class MemorySink implements DurableSink {
  private events: DurableEvent[] = [];

  append(event: DurableEvent): void {
    this.events.push(event);
  }

  readAll(): DurableEvent[] {
    return this.events.slice();
  }
}

const isTerminal = (event: DurableEvent): boolean => event.type === 'terminal';

export class DurableRunLog {
  constructor(
    private readonly sink: DurableSink,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  private nextSeq(): number {
    const events = this.sink.readAll();
    return events.length === 0 ? 1 : events[events.length - 1].seq + 1;
  }

  private append(
    operation: string,
    step: string,
    attempt: number,
    type: DurableEvent['type'],
    payload?: Record<string, unknown>,
  ): DurableEvent {
    const event: DurableEvent = {
      seq: this.nextSeq(),
      operation,
      step,
      attempt,
      type,
      payload,
      at: this.now(),
    };
    this.sink.append(event);
    return event;
  }

  intent(operation: string, step: string, attempt = 1, payload?: Record<string, unknown>): DurableEvent {
    return this.append(operation, step, attempt, 'intent', payload);
  }

  result(operation: string, step: string, attempt = 1, payload?: Record<string, unknown>): DurableEvent {
    return this.append(operation, step, attempt, 'result', payload);
  }

  terminal(operation: string, status: 'completed' | 'failed', payload?: Record<string, unknown>): DurableEvent {
    return this.append(operation, '*', 0, 'terminal', { status, ...payload });
  }

  resume(operation: string, allSteps: string[]): ResumeState {
    const events = this.sink.readAll().filter((event) => event.operation === operation);
    const lastTerminal = events.filter(isTerminal).slice(-1)[0];
    const settled = new Set<string>();

    for (const event of events) {
      if (event.type !== 'result') continue;
      settled.add(event.step);
    }

    const pendingSteps = allSteps.filter((step) => !settled.has(step));
    let status: RunStatus = pendingSteps.length === 0 ? 'completed' : 'running';
    if (lastTerminal?.payload?.status === 'failed') status = 'failed';

    return {
      status,
      pendingSteps,
      settledSteps: [...settled],
      lastTerminal,
    };
  }

  /** 同一 operation+step+attempt 的 intent 最多执行一次；崩溃恢复时用它做幂等闸门。 */
  isIntentSettled(operation: string, step: string, attempt: number): boolean {
    return this.sink
      .readAll()
      .some((event) => event.operation === operation && event.step === step && event.attempt === attempt && event.type === 'result');
  }

  serialize(): string {
    return this.sink
      .readAll()
      .map((event) => JSON.stringify(event))
      .join('\n');
  }

  static fromJsonl(text: string, sink: DurableSink = new MemorySink()): DurableRunLog {
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      const event = JSON.parse(line) as DurableEvent;
      sink.append(event);
    }
    return new DurableRunLog(sink);
  }
}
