import { ApiError, ErrorDetail } from './errors';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POSITIVE_INT_RE = /^[1-9][0-9]{0,15}$/;
const MONEY_RE = /^(0|[1-9][0-9]{0,11})(\.[0-9]{1,2})?$/;
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(\.\d{1,3})?)?(Z|([+-])(\d{2}):(\d{2}))$/;

export const PAGE_LIMIT_DEFAULT = 50;
export const PAGE_LIMIT_MAX = 200;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function parsePositiveIntString(value: string): number | null {
  if (!POSITIVE_INT_RE.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
}

export function isPositiveIntId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** Money as a decimal string, >= 0, at most 2 decimals, fits numeric(14,2). */
export function isMoney(value: unknown): value is string {
  return typeof value === 'string' && MONEY_RE.test(value);
}

export function moneyToCents(value: string): bigint {
  const [whole, frac = ''] = value.split('.');
  return BigInt(whole) * 100n + BigInt(frac.padEnd(2, '0'));
}

/** ISO 8601 with an offset (Z or ±hh:mm), real calendar date, at most ms precision. Returns epoch ms or null. */
export function parseIsoWithOffset(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const m = ISO_RE.exec(value);
  if (!m) return null;
  const [, y, mo, d, h, mi, s = '00', , , , oh, om] = m;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  if (year < 1000 || month < 1 || month > 12) return null;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < 1 || day > daysInMonth) return null;
  if (Number(h) > 23 || Number(mi) > 59 || Number(s) > 59) return null;
  if (oh !== undefined && (Number(oh) > 14 || Number(om) > 59)) return null;
  const ms = Date.parse(value);
  // An offset can push the UTC instant past year 9999, which PostgreSQL timestamptz rejects.
  if (Number.isNaN(ms) || new Date(ms).getUTCFullYear() > 9999) return null;
  return ms;
}

export function assertObject(body: unknown, field: string): Record<string, unknown> {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw ApiError.validation(`${field} must be a JSON object`, [{ field, issue: 'not an object' }]);
  }
  return body as Record<string, unknown>;
}

export function rejectUnknownFields(obj: Record<string, unknown>, allowed: readonly string[], prefix = ''): void {
  const unknown = Object.keys(obj).filter((k) => !allowed.includes(k));
  if (unknown.length > 0) {
    const details: ErrorDetail[] = unknown.map((k) => ({ field: prefix + k, issue: 'unknown field' }));
    throw ApiError.validation(`unknown field: ${prefix}${unknown[0]}`, details);
  }
}

export interface Paging {
  pageNo: number;
  limit: number;
  offset: number;
}

function queryInt(query: Record<string, unknown>, name: string, fallback: number, max: number): number {
  const raw = query[name];
  if (raw === undefined) return fallback;
  const n = typeof raw === 'string' ? parsePositiveIntString(raw) : null;
  if (n === null || n > max) {
    throw ApiError.validation(`${name} must be an integer from 1 to ${max}`, [{ field: name, issue: 'invalid' }]);
  }
  return n;
}

export function parsePaging(query: Record<string, unknown>): Paging {
  const limit = queryInt(query, 'limit', PAGE_LIMIT_DEFAULT, PAGE_LIMIT_MAX);
  const pageNo = queryInt(query, 'page_no', 1, Math.floor(Number.MAX_SAFE_INTEGER / PAGE_LIMIT_MAX));
  return { pageNo, limit, offset: (pageNo - 1) * limit };
}

/** rows were read with LIMIT limit + 1. */
export function page<T>(rows: T[], paging: Paging) {
  return {
    items: rows.slice(0, paging.limit),
    pagination: {
      page_no: paging.pageNo,
      limit: paging.limit,
      has_next: rows.length > paging.limit,
      has_previous: paging.pageNo > 1,
    },
  };
}
