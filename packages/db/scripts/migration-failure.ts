const sqliteCode = /\b(SQLITE_[A-Z_]{1,40})$/;

/** The SQLite code of a failed migration, or nothing. SQL, values and messages may be private. */
export function migrationFailureCode(error: unknown): string | undefined {
  for (let depth = 0; depth < 3 && error instanceof Error; depth += 1) {
    const code = sqliteCode.exec(error.message)?.[1];
    if (code) return code;
    error = error.cause;
  }
  return undefined;
}
