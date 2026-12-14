/**
 * Dual-runtime SQLite adapter.
 *
 * Production (Electron 32 main process) uses `better-sqlite3` (rebuilt for
 * Electron's ABI). Node 22 unit tests (`node --test`) pass `openNodeSqliteDriver`
 * backed by Node's built-in `node:sqlite` (`DatabaseSync`), matching the
 * existing pattern established in `src/main/codexMemory.ts`.
 *
 * Zero Electron imports.
 */

export interface SqliteRunResult {
  changes: number;
  lastInsertRowid?: number | bigint;
}

export interface SqliteStatement {
  run(...params: unknown[]): SqliteRunResult;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface SqliteDatabase {
  exec(sql: string): void;
  pragma(statement: string, options?: { simple?: boolean }): unknown;
  prepare(sql: string): SqliteStatement;
  transaction<T>(fn: () => T): () => T;
  close(): void;
}

export type SqliteDriverFactory = (dbPath: string) => SqliteDatabase;

/** Open a database via `better-sqlite3` (Electron main runtime). */
export function openBetterSqliteDriver(dbPath: string): SqliteDatabase {
  // Lazy require so loading this module under system Node 22 never dlopens Electron's native addon.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const Database = require('better-sqlite3') as typeof import('better-sqlite3');
  const db = new Database(dbPath);
  return {
    exec: (sql: string) => { db.exec(sql); },
    pragma: (statement: string, options?: { simple?: boolean }) => db.pragma(statement, options),
    prepare: (sql: string): SqliteStatement => {
      const stmt = db.prepare(sql);
      return {
        run: (...params: unknown[]) => {
          const r = stmt.run(...params);
          return { changes: Number(r.changes ?? 0), lastInsertRowid: r.lastInsertRowid };
        },
        get: (...params: unknown[]) => stmt.get(...params),
        all: (...params: unknown[]) => stmt.all(...params)
      };
    },
    transaction: <T>(fn: () => T): (() => T) => db.transaction(fn),
    close: () => { db.close(); }
  };
}

/** Open a database via Node 22 built-in `node:sqlite` (`DatabaseSync`). */
export function openNodeSqliteDriver(dbPath: string): SqliteDatabase {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { DatabaseSync } = require('node:sqlite') as {
    DatabaseSync: new (path: string) => {
      exec(sql: string): void;
      prepare(sql: string): {
        run(...params: unknown[]): { changes: number | bigint; lastInsertRowid?: number | bigint };
        get(...params: unknown[]): unknown;
        all(...params: unknown[]): unknown[];
      };
      close(): void;
    };
  };
  const db = new DatabaseSync(dbPath);
  let txDepth = 0;

  return {
    exec: (sql: string) => { db.exec(sql); },
    pragma: (statement: string, options?: { simple?: boolean }) => {
      const trimmed = statement.trim();
      const stmt = db.prepare(`PRAGMA ${trimmed}`);
      if (trimmed.includes('=')) {
        try {
          const rows = stmt.all();
          if (options?.simple) {
            const first = rows[0] as Record<string, unknown> | undefined;
            return first ? Object.values(first)[0] : undefined;
          }
          return rows;
        } catch {
          stmt.run();
          return undefined;
        }
      }
      const rows = stmt.all();
      if (options?.simple) {
        const first = rows[0] as Record<string, unknown> | undefined;
        return first ? Object.values(first)[0] : undefined;
      }
      return rows;
    },
    prepare: (sql: string): SqliteStatement => {
      const stmt = db.prepare(sql);
      return {
        run: (...params: unknown[]) => {
          const r = stmt.run(...params);
          return { changes: Number(r.changes ?? 0), lastInsertRowid: r.lastInsertRowid };
        },
        get: (...params: unknown[]) => stmt.get(...params),
        all: (...params: unknown[]) => stmt.all(...params)
      };
    },
    transaction: <T>(fn: () => T): (() => T) => {
      return () => {
        const outer = txDepth === 0;
        const sp = `sp_sa_${txDepth}`;
        if (outer) db.exec('BEGIN IMMEDIATE');
        else db.exec(`SAVEPOINT ${sp}`);
        txDepth += 1;
        try {
          const out = fn();
          txDepth -= 1;
          if (outer) db.exec('COMMIT');
          else db.exec(`RELEASE SAVEPOINT ${sp}`);
          return out;
        } catch (err) {
          txDepth -= 1;
          try {
            if (outer) db.exec('ROLLBACK');
            else {
              db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
              db.exec(`RELEASE SAVEPOINT ${sp}`);
            }
          } catch { /* ignore secondary rollback error */ }
          throw err;
        }
      };
    },
    close: () => { db.close(); }
  };
}
