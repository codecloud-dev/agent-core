// @mox/agent-core · Cloudflare D1 适配器
// 用 Cloudflare D1 实现 Storage 接口。其余护栏 / 元认知逻辑完全平台无关。
//
// 设计：核心包不规定表结构——表名与列名由调用方在构造时传入，
// 避免把某个业务库的私有 schema 写死在通用包里。

import type { Storage } from '../types';

// 最小 D1 类型声明（避免强制依赖 @cloudflare/workers-types）。
interface D1PreparedStatement {
  bind(...values: any[]): D1PreparedStatement;
  first<T = any>(): Promise<T | null>;
  run(): Promise<unknown>;
  all<T = any>(): Promise<{ results?: T[]; rows?: T[] } | T[]>;
}
export interface D1Like {
  prepare(sql: string): D1PreparedStatement;
}

export interface D1StorageOptions {
  /** 键值表名，默认 'kv_store'（中立名，调用方可传自己的表） */
  table?: string;
  /** 键列名，默认 'key' */
  keyColumn?: string;
  /** 值列名，默认 'value' */
  valueColumn?: string;
}

// 表名 / 列名会拼进 SQL 且无法参数化，必须限定为安全标识符，
// 防止调用方从动态来源构造表名时引入 SQL 注入。
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function assertIdent(name: string, label: string): void {
  if (!IDENT_RE.test(name)) {
    throw new Error(`D1Storage: 非法的${label} "${name}"（仅允许字母、数字、下划线，且不能以数字开头）`);
  }
}

/**
 * 基于一张 (key TEXT PRIMARY KEY, value TEXT) 键值表实现 Storage。
 *
 * 期望表结构（可用 migrations.sql 自建）：
 *   CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT);
 *
 * @example
 *   const storage = new D1Storage(env.DB, { table: 'agent_kv' });
 */
export class D1Storage implements Storage {
  private readonly table: string;
  private readonly keyCol: string;
  private readonly valCol: string;

  constructor(private db: D1Like, opts: D1StorageOptions = {}) {
    this.table = opts.table || 'kv_store';
    this.keyCol = opts.keyColumn || 'key';
    this.valCol = opts.valueColumn || 'value';
    assertIdent(this.table, '表名');
    assertIdent(this.keyCol, '键列名');
    assertIdent(this.valCol, '值列名');
  }

  async getJSON<T = unknown>(key: string): Promise<T | null> {
    const sql = `SELECT ${this.valCol} FROM ${this.table} WHERE ${this.keyCol} = ?`;
    const row = await this.db.prepare(sql).bind(key).first<Record<string, unknown>>();
    if (!row) return null;
    const raw = row[this.valCol];
    if (typeof raw !== 'string') return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  async setJSON(key: string, value: unknown): Promise<void> {
    const sql =
      `INSERT INTO ${this.table} (${this.keyCol}, ${this.valCol}) VALUES (?, ?) ` +
      `ON CONFLICT(${this.keyCol}) DO UPDATE SET ${this.valCol} = excluded.${this.valCol}`;
    await this.db.prepare(sql).bind(key, JSON.stringify(value)).run();
  }

  // 数据库层的原子 CAS：条件 UPDATE 由 SQLite/D1 保证行级原子，
  // 因此多个 Worker 实例并发领取额度也不会互相击穿。
  async compareAndSwapJSON(key: string, expected: unknown, next: unknown): Promise<boolean> {
    const nextRaw = JSON.stringify(next);
    if (expected === null) {
      // 期望键不存在：用 INSERT OR IGNORE，靠主键冲突判断成败。
      const sql = `INSERT OR IGNORE INTO ${this.table} (${this.keyCol}, ${this.valCol}) VALUES (?, ?)`;
      const res = await this.db.prepare(sql).bind(key, nextRaw).run();
      return changesOf(res) > 0;
    }
    const sql =
      `UPDATE ${this.table} SET ${this.valCol} = ? ` +
      `WHERE ${this.keyCol} = ? AND ${this.valCol} = ?`;
    const res = await this.db.prepare(sql).bind(nextRaw, key, JSON.stringify(expected)).run();
    return changesOf(res) > 0;
  }

  async delete(key: string): Promise<void> {
    const sql = `DELETE FROM ${this.table} WHERE ${this.keyCol} = ?`;
    await this.db.prepare(sql).bind(key).run();
  }

  async listKeys(prefix?: string): Promise<string[]> {
    const sql = prefix
      ? `SELECT ${this.keyCol} AS k FROM ${this.table} WHERE ${this.keyCol} LIKE ?`
      : `SELECT ${this.keyCol} AS k FROM ${this.table}`;
    const stmt = this.db.prepare(sql);
    const res = prefix
      ? await stmt.bind(`${prefix.replace(/([%_])/g, '\\$1')}%`).all()
      : await stmt.all();
    const rows = (res as any)?.results ?? (res as any)?.rows ?? (Array.isArray(res) ? res : []);
    return (rows as { k: string }[]).map((r) => r.k);
  }
}

// D1 的 run() 结果带 changes（部分兼容层放在 meta.changes），兼容两种形态。
function changesOf(res: unknown): number {
  if (!res || typeof res !== 'object') return 0;
  const r = res as { changes?: number; meta?: { changes?: number } };
  const n = r.changes ?? r.meta?.changes;
  return typeof n === 'number' && Number.isFinite(n) ? n : 0;
}
