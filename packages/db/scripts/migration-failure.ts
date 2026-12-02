const sqliteCode = /\b(SQLITE_[A-Z_]{1,40})$/;

/** The SQLite code of a failed migration, or nothing. SQL, values and messages may be private. */
export function migrationFailureCode(error: Error): string | undefined {
  let current = error;
  for (let depth = 0; depth < 3; depth += 1) {
    const code = sqliteCode.exec(current.message)?.[1];
    if (code) return code;
    if (!(current.cause instanceof Error)) return undefined;
    current = current.cause;
  }
  return undefined;
}
