import { sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { CursorCodec } from "../cursor.js";

type StringKeys<T> = { [K in keyof T]: T[K] extends string ? K : never }[keyof T];

/** The key of `selection` whose value is exactly the column `C`. */
type ColumnKey<S, C> = { [K in keyof S]: S[K] extends C ? K : never }[keyof S];

type DateColumn = AnyPgColumn & { _: { data: Date } };
type StringColumn = AnyPgColumn & { _: { data: string } };

/**
 * The Postgres twin of `../pagination.ts`: the same keyset skeleton, with the
 * timestamp bound through the column's own encoder (`timestamptz(3)`, so a
 * `Date` crosses the driver unchanged and cursors keep milliseconds) and the
 * same `(created_at, id) < (cursor)` row comparison, anchored on the last
 * returned row.
 */
export async function keysetPage<S, C extends DateColumn, T>(args: {
  codec: CursorCodec;
  cursor: string | undefined;
  limit: number;
  // Type-only, exactly as on D1: it ties `createdAtField` to `createdAt`.
  selection: S;
  createdAt: C;
  createdAtField: ColumnKey<S, C> & keyof T;
  id: StringColumn;
  idField: StringKeys<T>;
  fetchPage: (cursorFilter: SQL | undefined) => Promise<T[]>;
}): Promise<{ items: T[]; nextCursor: string | null }> {
  const decoded = args.cursor ? args.codec.decode(args.cursor) : undefined;
  const cursorFilter = decoded
    ? sql`(${args.createdAt}, ${args.id}) < (${sql.param(decoded.createdAt, args.createdAt)}, ${sql.param(decoded.id, args.id)})`
    : undefined;

  const rows = await args.fetchPage(cursorFilter);

  const hasMore = rows.length > args.limit;
  const items = hasMore ? rows.slice(0, args.limit) : rows;
  const last = items.at(-1);

  if (!hasMore || !last) return { items, nextCursor: null };

  // SAFETY: ColumnKey ties each selected field to its Drizzle column.
  return {
    items,
    nextCursor: args.codec.encode(last[args.createdAtField] as Date, last[args.idField] as string),
  };
}
