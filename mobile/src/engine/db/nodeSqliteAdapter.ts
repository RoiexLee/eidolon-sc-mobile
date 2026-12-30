// Synchronous SQLite adapter backed by Node 24's built-in `node:sqlite` (for Vitest / offline tests).
// Uses `process.getBuiltinModule("node:sqlite")` dynamically so mobile TypeScript (`no @types/node`)
// and Metro bundler stay completely clean without referencing Node types or static `require("node:sqlite")`.

import type { SqlDatabase, SqlParam, SqlRunResult } from "./types";

interface NodeSqliteRunResult {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
}

interface NodeSqliteStatement {
  run(...params: unknown[]): NodeSqliteRunResult;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
}

interface NodeSqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): NodeSqliteStatement;
  close(): void;
}

interface NodeSqliteModule {
  DatabaseSync: new (location: string) => NodeSqliteDatabase;
}

function loadNodeSqliteModule(): NodeSqliteModule {
  const g = globalThis as {
    process?: { getBuiltinModule?: (id: string) => unknown };
    require?: (id: string) => unknown;
  };
  const builtin = g.process?.getBuiltinModule?.("node:sqlite");
  if (builtin && typeof (builtin as NodeSqliteModule).DatabaseSync === "function") {
    return builtin as NodeSqliteModule;
  }
  if (typeof g.require === "function") {
    const mod = g.require("node:sqlite") as NodeSqliteModule | undefined;
    if (mod && typeof mod.DatabaseSync === "function") {
      return mod;
    }
  }
  throw new Error("Node built-in `node:sqlite` is not available in this runtime (requires Node 22.5+/24).");
}

function cloneRow<T extends Record<string, unknown>>(row: Record<string, unknown>): T {
  // `node:sqlite` returns null-prototype objects; convert to plain objects for predictable ergonomics.
  return { ...row } as T;
}

export function openNodeSqlite(dbPath = ":memory:"): SqlDatabase {
  const { DatabaseSync } = loadNodeSqliteModule();
  const db = new DatabaseSync(dbPath);

  if (dbPath !== ":memory:") {
    try {
      db.exec("PRAGMA journal_mode = WAL;");
    } catch {
      // Ignore if WAL is unsupported on a special filesystem or URI.
    }
  }
  db.exec(
    [
      "PRAGMA synchronous = NORMAL;",
      "PRAGMA busy_timeout = 5000;",
      "PRAGMA foreign_keys = ON;",
      "PRAGMA secure_delete = ON;",
    ].join("\n"),
  );

  let txDepth = 0;
  let savepointSeq = 0;

  return {
    exec(sql: string): void {
      db.exec(sql);
    },

    run(sql: string, params?: readonly SqlParam[]): SqlRunResult {
      const stmt = db.prepare(sql);
      const res = params && params.length > 0 ? stmt.run(...params) : stmt.run();
      return {
        changes: Number(res.changes),
        lastInsertRowid: Number(res.lastInsertRowid),
      };
    },

    get<T extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly SqlParam[],
    ): T | null {
      const stmt = db.prepare(sql);
      const row = params && params.length > 0 ? stmt.get(...params) : stmt.get();
      return row ? cloneRow<T>(row) : null;
    },

    all<T extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly SqlParam[],
    ): T[] {
      const stmt = db.prepare(sql);
      const rows = params && params.length > 0 ? stmt.all(...params) : stmt.all();
      return rows.map((row) => cloneRow<T>(row));
    },

    transaction<T>(fn: () => T): T {
      if (txDepth === 0) {
        db.exec("BEGIN IMMEDIATE;");
        txDepth += 1;
        try {
          const result = fn();
          db.exec("COMMIT;");
          return result;
        } catch (error) {
          try {
            db.exec("ROLLBACK;");
          } catch {
            // Preserve the original failure.
          }
          throw error;
        } finally {
          txDepth -= 1;
        }
      }

      const sp = `sp_${++savepointSeq}`;
      db.exec(`SAVEPOINT ${sp};`);
      txDepth += 1;
      try {
        const result = fn();
        db.exec(`RELEASE SAVEPOINT ${sp};`);
        return result;
      } catch (error) {
        try {
          db.exec(`ROLLBACK TO SAVEPOINT ${sp};`);
          db.exec(`RELEASE SAVEPOINT ${sp};`);
        } catch {
          // Preserve the original failure.
        }
        throw error;
      } finally {
        txDepth -= 1;
      }
    },

    close(): void {
      db.close();
    },
  };
}
