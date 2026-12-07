import { createHash } from "node:crypto";
import {
  isBoolean,
  isNumber,
  isText,
  type ColumnMeta,
  type TargetRow,
  type TargetValue,
} from "./tables.js";

const MASK = 0xffff_ffff_ffff_ffffn;

/**
 * The comparison's one checksum: per row, a SHA-256 of a canonical text of the
 * transformed values; per table, the 64-bit sum of those digests (mod 2^64)
 * and the row count. A sum (not XOR) keeps duplicate rows visible, and the
 * canonical text makes D1's integers and Postgres's `Date`/boolean/jsonb
 * values agree. The same function hashes both sides.
 */
export function canonicalValue(value: TargetValue | undefined): string {
  if (value === null || value === undefined) return "~";
  if (value instanceof Date) return `d${value.getTime()}`;
  if (isBoolean(value)) return value ? "b1" : "b0";
  if (isNumber(value)) return `n${String(value)}`;
  if (isText(value)) return `s${value.length}:${value}`;
  if (Array.isArray(value)) return `a[${value.map(canonicalValue).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `o{${keys.map((key) => `${canonicalValue(key)}=${canonicalValue(value[key])}`).join(",")}}`;
}

export function canonicalRow(row: TargetRow, columns: ColumnMeta[]): string {
  return columns.map((column) => canonicalValue(row.get(column.name))).join("\u001f");
}

export function rowDigest(row: TargetRow, columns: ColumnMeta[]): bigint {
  const digest = createHash("sha256").update(canonicalRow(row, columns)).digest();
  return digest.readBigUInt64BE(0);
}

export interface Summary {
  rows: number;
  checksum: string;
}

export class Checksum {
  #rows = 0;
  #sum = 0n;

  add(row: TargetRow, columns: ColumnMeta[]): void {
    this.#rows += 1;
    this.#sum = (this.#sum + rowDigest(row, columns)) & MASK;
  }

  summary(): Summary {
    return { rows: this.#rows, checksum: this.#sum.toString(16).padStart(16, "0") };
  }
}

export function addSummaries(left: Summary, right: Summary): Summary {
  const sum = ((BigInt(`0x${left.checksum}`) + BigInt(`0x${right.checksum}`)) & MASK)
    .toString(16)
    .padStart(16, "0");
  return { rows: left.rows + right.rows, checksum: sum };
}

export function emptySummary(): Summary {
  return { rows: 0, checksum: "0000000000000000" };
}

export function summariesEqual(left: Summary, right: Summary): boolean {
  return left.rows === right.rows && left.checksum === right.checksum;
}
