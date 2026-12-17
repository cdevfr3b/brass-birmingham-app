/**
 * better-sqlite3 相容層，用 Node 22+ 內置 node:sqlite 實作。
 * 目的：雲端 sandbox（無 native compiler）也能跑，無需 better-sqlite3 編釋。
 *
 * 只實作本 repo 用到的 API：
 *   Database: prepare / exec / pragma / transaction / close
 *   Statement: all / get / run / raw （raw 回 array 模式）
 * 語意對齊 better-sqlite3：run 回 {lastInsertRowid, changes}，get 無列回 undefined，
 * transaction(fn) 回一個-callable（附 .deferred/.immediate/.exclusive），語句為同步。
 */
import { createRequire } from 'node:module';
import type { SQLInputValue, DatabaseSync as DatabaseSyncType, StatementSync } from 'node:sqlite';

// 用 createRequire 載入 node:sqlite，避開 Vite/vite-node 對新 node: builtin 的
// transform（否則會被改寫成 'sqlite' 而 resolve 失敗）。plain node 亦相容。
const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as {
  DatabaseSync: new (path: string) => DatabaseSyncType;
};

type Params = SQLInputValue[];

class StatementShim {
  constructor(
    private readonly stmt: StatementSync,
    private readonly db: DatabaseSyncType,
    private readonly sql: string,
    private readonly isRaw: boolean = false,
  ) {}

  /**
   * better-sqlite3 的 stmt.raw() 回一個「array 模式」statement，不影響原 statement。
   * node:sqlite 的 setReturnArrays 是 statement-level 持久設定且 drizzle 會 cache
   * prepared statement，因此這裡重新 prepare 一條，避免污染原 object-mode statement。
   */
  raw(): StatementShim {
    if (this.isRaw) return this;
    const fresh = this.db.prepare(this.sql);
    fresh.setReturnArrays(true);
    return new StatementShim(fresh, this.db, this.sql, true);
  }

  private args(params: Params): SQLInputValue[] {
    // drizzle 經 better-sqlite3 adapter 傳入的參數：可變參數或 null/undefined。
    // node:sqlite 不接受 undefined，統一轉 null；array 原則上不會作為單一 bind value。
    return params.map((v) => (v === undefined ? null : v)) as SQLInputValue[];
  }

  all(...params: Params): unknown[] {
    return this.stmt.all(...this.args(params)) as unknown[];
  }

  get(...params: Params): unknown {
    return this.stmt.get(...this.args(params));
  }

  run(...params: Params): { lastInsertRowid: number; changes: number } {
    const r = this.stmt.run(...this.args(params)) as { lastInsertRowid: number; changes: number };
    return { lastInsertRowid: Number(r.lastInsertRowid), changes: r.changes };
  }

  iterate(...params: Params): IterableIterator<unknown> {
    return this.stmt.iterate(...this.args(params)) as IterableIterator<unknown>;
  }
}

type TxFn<F extends (...args: never[]) => unknown> = ((
  ...args: Parameters<F>
) => ReturnType<F>) & {
  deferred: (...args: Parameters<F>) => ReturnType<F>;
  immediate: (...args: Parameters<F>) => ReturnType<F>;
  exclusive: (...args: Parameters<F>) => ReturnType<F>;
  default: (...args: Parameters<F>) => ReturnType<F>;
};

/**
 * 對應 better-sqlite3 db.transaction(fn)：返回一個 callable function，
 * 本身即 deferred 執行，並掛 .deferred/.immediate/.exclusive/.default。
 * drizzle 會先用 db.transaction(fn) 拎到 function，再 function['deferred'](tx) 直接執行。
 */
function makeTransaction<F extends (...args: never[]) => unknown>(
  db: DatabaseSyncType,
  fn: F,
): TxFn<F> {
  const run = (mode: 'deferred' | 'immediate' | 'exclusive') => (...args: Parameters<F>) => {
    db.exec(`BEGIN ${mode.toUpperCase()}`);
    try {
      const result = fn(...args) as ReturnType<F>;
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };
  const tx = run('deferred') as TxFn<F>;
  tx.deferred = run('deferred');
  tx.immediate = run('immediate');
  tx.exclusive = run('exclusive');
  tx.default = run('deferred');
  return tx;
}

class DatabaseShim {
  private readonly db: DatabaseSyncType;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
  }

  prepare(sql: string): StatementShim {
    return new StatementShim(this.db.prepare(sql), this.db, sql);
  }

  exec(sql: string): this {
    this.db.exec(sql);
    return this;
  }

  pragma(sql: string): unknown {
    // 支援 'journal_mode = WAL' / 'foreign_keys = ON' / 純讀 'xxx'
    const m = sql.match(/^\s*(\w+)\s*=\s*(.+?)\s*$/);
    if (m) {
      this.db.exec(`PRAGMA ${m[1]} = ${m[2]}`);
      return undefined;
    }
    return this.db.prepare(`PRAGMA ${sql}`).get();
  }

  transaction<T extends (...args: never[]) => unknown>(fn: T): TxFn<T> {
    return makeTransaction<T>(this.db, fn);
  }

  close(): void {
    // WAL 模式下 -shm/-wal 附檔在 node:sqlite 關閉後仍可能被 OS 短暫鎖住
    //（Windows 尤其明顯，test cleanup 的 unlink 會 EBUSY）。切回 DELETE journal
    // 會強制 checkpoint 並移除附檔，行為貼近 better-sqlite3 的 close。
    try {
      this.db.exec('PRAGMA journal_mode = DELETE');
    } catch {
      // ':memory:' 或唯讀庫忽略
    }
    this.db.close();
  }
}

export default DatabaseShim;
