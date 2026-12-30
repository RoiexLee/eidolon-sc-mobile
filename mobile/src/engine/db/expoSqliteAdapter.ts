// Synchronous SQLite adapter backed by `expo-sqlite` for iOS / Android runtimes.

import { openDatabaseSync, type SQLiteBindValue } from "expo-sqlite";
import type { SqlDatabase, SqlParam, SqlRunResult } from "./types";

const INIT_PRAGMAS = [
  "PRAGMA journal_mode = WAL;",
  "PRAGMA synchronous = NORMAL;",
  "PRAGMA busy_timeout = 5000;",
  "PRAGMA foreign_keys = ON;",
  "PRAGMA secure_delete = ON;",
].join("\n");

function toBindParams(params?: readonly SqlParam[]): SQLiteBindValue[] {
  if (!params || params.length === 0) {
    return [];
  }
  return params.map((value) => (typeof value === "bigint" ? Number(value) : value));
}

export function openExpoSqlite(name = "eidolon_user.db"): SqlDatabase {
  const db = openDatabaseSync(name);
  db.execSync(INIT_PRAGMAS);

  let txDepth = 0;
  let savepointSeq = 0;

  return {
    exec(sql: string): void {
      db.execSync(sql);
    },

    run(sql: string, params?: readonly SqlParam[]): SqlRunResult {
      const res = db.runSync(sql, toBindParams(params));
      return {
        changes: res.changes,
        lastInsertRowid: res.lastInsertRowId,
      };
    },

    get<T extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly SqlParam[],
    ): T | null {
      return db.getFirstSync<T>(sql, toBindParams(params)) ?? null;
    },

    all<T extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly SqlParam[],
    ): T[] {
      return db.getAllSync<T>(sql, toBindParams(params));
    },

    transaction<T>(fn: () => T): T {
      if (txDepth === 0) {
        let result!: T;
        db.withTransactionSync(() => {
          txDepth += 1;
          try {
            result = fn();
          } finally {
            txDepth -= 1;
          }
        });
        return result;
      }

      const sp = `sp_${++savepointSeq}`;
      db.execSync(`SAVEPOINT ${sp};`);
      txDepth += 1;
      try {
        const result = fn();
        db.execSync(`RELEASE SAVEPOINT ${sp};`);
        return result;
      } catch (error) {
        try {
          db.execSync(`ROLLBACK TO SAVEPOINT ${sp};`);
          db.execSync(`RELEASE SAVEPOINT ${sp};`);
        } catch {
          // Ignore rollback cleanup failure so the original error propagates.
        }
        throw error;
      } finally {
        txDepth -= 1;
      }
    },

    close(): void {
      db.closeSync();
    },
  };
}
