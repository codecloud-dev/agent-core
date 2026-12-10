// @mox/agent-core · 可替换服务插槽
// 与 moxsh-terminal 的 MFP Bundle 模型保持一致：官方实现只是默认 bundle，
// 第三人可以提供同名插槽覆盖；撤销时按逆序恢复，唯一不可替换的是官方市场信任锚。

export const OFFICIAL_BUNDLE_OWNER = 'bundle.official';
export const OFFICIAL_MARKET_ID = 'market.official';
export const OFFICIAL_MARKET_SLOT = `provider:${OFFICIAL_MARKET_ID}`;

export interface SlotEntry<T = unknown> {
  slot: string;
  owner: string;
  value: T;
}

interface OverrideRecord {
  owner: string;
  slot: string;
  previous?: SlotEntry;
}

/** 判断插槽是否属于唯一信任锚；除此之外一切皆可替换。 */
export function isReservedSlot(slot: string): boolean {
  return slot === OFFICIAL_MARKET_SLOT || slot.split(':').includes(OFFICIAL_MARKET_ID);
}

/**
 * 零依赖的可逆服务注册表。
 * - registerDefault：登记官方默认 bundle；它与第三方走同一张插槽表。
 * - provide：覆盖目标插槽，返回被替换者；覆盖可被 revoke(owner) 逆序撤销。
 * - resolve / ownerOf：Consumer 侧只认插槽 key，不关心背后是谁。
 */
export class ServiceSlots {
  private readonly active = new Map<string, SlotEntry>();
  private readonly history: OverrideRecord[] = [];
  readonly audit: string[] = [];

  constructor(private readonly anchors: readonly string[] = [OFFICIAL_MARKET_ID]) {}

  /** 登记官方默认实现；同名重复登记按覆盖处理，用于 bundle 初始化。 */
  registerDefault<T>(slot: string, owner: string, value: T): SlotEntry<T> {
    const entry: SlotEntry<T> = { slot, owner, value };
    this.active.set(slot, entry);
    this.audit.push(`default:${owner}:${slot}`);
    return entry;
  }

  /** 返回插槽当前有效实现；找不到返回 undefined。 */
  resolve<T>(slot: string): T | undefined {
    return this.active.get(slot)?.value as T | undefined;
  }

  /** 返回插槽当前 owner；用于 UI 展示「官方默认 / 第三方插件」。 */
  ownerOf(slot: string): string | undefined {
    return this.active.get(slot)?.owner;
  }

  /**
   * 覆盖一个插槽。官方功能与第三方功能都从这里走。
   * 唯一拒绝的是官方市场信任锚，防止把「市场本身」替换掉。
   */
  provide<T>(slot: string, owner: string, value: T): SlotEntry | undefined {
    if (isReservedSlot(slot)) {
      throw new Error(`reserved slot cannot be replaced: ${slot}`);
    }
    if (this.anchors.includes(owner)) {
      throw new Error(`trust anchor cannot provide third-party slots: ${owner}`);
    }
    const previous = this.active.get(slot);
    const entry: SlotEntry<T> = { slot, owner, value };
    this.active.set(slot, entry);
    this.history.push({ owner, slot, previous });
    this.audit.push(`provide:${owner}:${slot}`);
    return previous;
  }

  /** 撤销某 owner 的全部覆盖，严格按后入先出恢复。 */
  revoke(owner: string): string[] {
    const restored: string[] = [];
    for (let i = this.history.length - 1; i >= 0; i -= 1) {
      const record = this.history[i];
      if (record.owner !== owner) continue;
      this.history.splice(i, 1);
      if (record.previous) {
        this.active.set(record.slot, record.previous);
      } else {
        this.active.delete(record.slot);
      }
      restored.push(record.slot);
      this.audit.push(`revoke:${owner}:${record.slot}`);
    }
    return restored;
  }

  /** 列出当前插槽快照，供调试面板 / 测试核对。 */
  list(): SlotEntry[] {
    return [...this.active.values()].map((entry) => ({ ...entry }));
  }
}
