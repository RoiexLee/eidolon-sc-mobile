// Synchronous SQLite abstraction shared by mobile (`expo-sqlite`) and Node/Vitest (`node:sqlite`).

export type SqlParam = string | number | bigint | Uint8Array | null;

export interface SqlRunResult {
  changes: number;
  lastInsertRowid: number;
}

export interface SqlDatabase {
  exec(sql: string): void;
  run(sql: string, params?: readonly SqlParam[]): SqlRunResult;
  get<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlParam[],
  ): T | null;
  all<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlParam[],
  ): T[];
  transaction<T>(fn: () => T): T;
  close(): void;
}
