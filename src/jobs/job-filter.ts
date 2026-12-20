import { ApiError, ErrorDetail } from '../common/errors';
import {
  assertObject,
  isMoney,
  isPositiveIntId,
  moneyToCents,
  parseIsoWithOffset,
  rejectUnknownFields,
} from '../common/validation';

export const DEAL_STATUSES = ['open', 'won', 'lost', 'abandoned'] as const;

/** One entry per filter_<field> column, in column order. null = field not used. */
export interface JobFilter {
  stage_id: number | null;
  created_by: number | null;
  status: string | null;
  value_min: string | null;
  value_max: string | null;
  created_from: string | null;
  created_to: string | null;
}

export const FILTER_FIELDS = [
  'stage_id',
  'created_by',
  'status',
  'value_min',
  'value_max',
  'created_from',
  'created_to',
] as const satisfies readonly (keyof JobFilter)[];

export const FILTER_COLUMN_TYPES: Record<keyof JobFilter, string> = {
  stage_id: 'bigint',
  created_by: 'bigint',
  status: 'text',
  value_min: 'numeric',
  value_max: 'numeric',
  created_from: 'timestamptz',
  created_to: 'timestamptz',
};

export interface SubmitInput {
  filter: JobFilter;
  targetStageId: number;
}

/** Shape-only validation (400). Stage existence and activity are checked against the database later (422). */
export function parseSubmitBody(body: unknown): SubmitInput {
  const b = assertObject(body, 'body');
  rejectUnknownFields(b, ['filter', 'target_stage_id']);
  if (b.filter === undefined) {
    throw ApiError.validation('filter is required', [{ field: 'filter', issue: 'required' }]);
  }
  const f = assertObject(b.filter, 'filter');
  rejectUnknownFields(f, FILTER_FIELDS, 'filter.');

  const details: ErrorDetail[] = [];
  const bad = (field: string, issue: string) => details.push({ field, issue });
  const filter: JobFilter = {
    stage_id: null,
    created_by: null,
    status: null,
    value_min: null,
    value_max: null,
    created_from: null,
    created_to: null,
  };
  let fromMs: number | null = null;
  let toMs: number | null = null;

  for (const key of FILTER_FIELDS) {
    if (!(key in f)) continue;
    const v = f[key];
    const field = `filter.${key}`;
    switch (key) {
      case 'stage_id':
      case 'created_by':
        if (isPositiveIntId(v)) filter[key] = v;
        else bad(field, 'must be a positive integer');
        break;
      case 'status':
        if (typeof v === 'string' && (DEAL_STATUSES as readonly string[]).includes(v)) filter.status = v;
        else bad(field, `must be one of ${DEAL_STATUSES.join(', ')}`);
        break;
      case 'value_min':
      case 'value_max':
        if (isMoney(v)) filter[key] = v;
        else bad(field, 'must be a decimal string >= 0 with at most 2 decimals and 12 integer digits');
        break;
      case 'created_from':
      case 'created_to': {
        const ms = parseIsoWithOffset(v);
        if (ms === null) {
          bad(field, 'must be an ISO 8601 date-time with an offset (Z or ±hh:mm), at most ms precision');
          break;
        }
        filter[key] = new Date(ms).toISOString();
        if (key === 'created_from') fromMs = ms;
        else toMs = ms;
        break;
      }
    }
  }

  if (Object.keys(f).length === 0) bad('filter', 'needs at least one field');
  if (!isPositiveIntId(b.target_stage_id)) bad('target_stage_id', 'required, must be a positive integer');
  if (details.length > 0) throw ApiError.validation(`${details[0].field} ${details[0].issue}`, details);

  if (filter.value_min !== null && filter.value_max !== null && moneyToCents(filter.value_min) > moneyToCents(filter.value_max)) {
    throw ApiError.validation('value_min must be less than or equal to value_max', [
      { field: 'filter.value_min', issue: 'greater than value_max' },
    ]);
  }
  if (fromMs !== null && toMs !== null && fromMs > toMs) {
    throw ApiError.validation('created_from must be less than or equal to created_to', [
      { field: 'filter.created_from', issue: 'later than created_to' },
    ]);
  }
  const targetStageId = b.target_stage_id as number;
  if (filter.stage_id !== null && filter.stage_id === targetStageId) {
    throw ApiError.validation('filter.stage_id must differ from target_stage_id', [
      { field: 'filter.stage_id', issue: 'equals target_stage_id' },
    ]);
  }
  return { filter, targetStageId };
}

/** Builds the response filter from the non-null filter_<field> columns, using the request field names. */
export function filterFromRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of FILTER_FIELDS) {
    const v = row[`filter_${key}`];
    if (v !== null && v !== undefined) out[key] = v;
  }
  return out;
}
