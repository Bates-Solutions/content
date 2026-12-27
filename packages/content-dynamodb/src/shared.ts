// Helpers the article, page and term repositories share. Not exported from the package.
import { BatchGetCommand, GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { fieldsSchema, requireUtcTimestamp } from '@bates-solutions/content-core';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { Key, KeyNames } from './keys.js';
import type { Issue, StoreError, StoreResult, TermRef } from './store.js';

export interface Context {
  client: DynamoDBDocumentClient;
  table: string;
  prefix: string;
  names: KeyNames;
}

/** What a repository needs from a zod schema; kept structural so zod stays content-core's peer. */
export interface Parser<T> {
  safeParse(
    value: unknown
  ): { success: true; data: T } | { success: false; error: { issues: Issue[] } };
}

/** A key in the host's attribute names. */
export function keyOf(names: KeyNames, key: Key): Record<string, string> {
  return { [names.pk]: key.pk, [names.sk]: key.sk };
}

/**
 * Checks an item's `fields` with the host's schema, after the item's own
 * schema has checked they are JSON. Without a host schema, `fields` are
 * refused: nothing is stored unchecked. The schema's output must be JSON
 * too (a transform to a `Date` would not read back as one); keys left
 * `undefined` are dropped, since DynamoDB can't store them. The schema must
 * also return its own output unchanged, since an update runs the stored
 * fields through it again: a schema that turns `'12'` into `12` and refuses
 * numbers would block every later update, and one that scales a number would
 * scale it again on every edit.
 */
export function withFields<T extends { fields?: unknown }>(
  item: T,
  parser: Parser<unknown> | undefined
): StoreResult<T> {
  if (item.fields === undefined) return { ok: true, value: item };
  if (parser === undefined) {
    return invalidFields([{ path: [], message: 'no fields schema is configured' }]);
  }
  const parsed = parser.safeParse(item.fields);
  if (!parsed.success) return invalidFields(parsed.error.issues);
  const checked = fieldsSchema.safeParse(parsed.data);
  if (!checked.success) {
    return invalidFields(
      checked.error.issues.map(({ path, message }) => ({
        path,
        message: `the fields schema returned a value that isn't stored as is: ${message}`,
      }))
    );
  }
  const stored: unknown = JSON.parse(JSON.stringify(checked.data));
  const again = parser.safeParse(stored);
  if (!again.success) {
    return invalidFields(
      again.error.issues.map(({ path, message }) => ({
        path,
        message: `the fields schema refuses its own output, so later updates would fail: ${message}`,
      }))
    );
  }
  if (JSON.stringify(again.data) !== JSON.stringify(stored)) {
    return invalidFields([
      {
        path: [],
        message: 'the fields schema changes its own output, so every update would change it again',
      },
    ]);
  }
  return { ok: true, value: { ...item, fields: stored } };
}

function invalidFields(issues: readonly Issue[]): StoreResult<never> {
  return {
    ok: false,
    error: 'invalid',
    issues: issues.map(({ path, message }) => ({ path: ['fields', ...path], message })),
  };
}

/** Parses with the schema, dropping undefined fields so they are never written. */
export function parseWith<T>(schema: Parser<T>, value: unknown): StoreResult<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    return {
      ok: false,
      error: 'invalid',
      issues: parsed.error.issues.map(({ path, message }) => ({ path, message })),
    };
  }
  return { ok: true, value: compact(parsed.data) };
}

/** The record without the store's own attributes: the item and its revision. */
export function storedOf(
  rec: Record<string, unknown>,
  internal: readonly string[]
): { item: unknown; rev: number } {
  const item: Record<string, unknown> = { ...rec };
  for (const name of internal) Reflect.deleteProperty(item, name);
  return { item, rev: Number(rec['rev']) };
}

export function notExists(names: KeyNames): Record<string, unknown> {
  return {
    ConditionExpression: 'attribute_not_exists(#pk)',
    ExpressionAttributeNames: { '#pk': names.pk },
  };
}

/**
 * The attribute that marks a tombstone: what a remove leaves at an item's key
 * in place of the item. It holds the revision after the item's last, so an
 * item created at the key later carries on from there, and a revision read
 * from the removed item never matches a later one. Reads treat it as missing.
 */
export const REMOVED = 'removed';

export function isRemoved(rec: Record<string, unknown>): boolean {
  return rec[REMOVED] === true;
}

/** The record, or undefined when there is none or it is a tombstone. */
export function live(
  rec: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  return rec === undefined || isRemoved(rec) ? undefined : rec;
}

/** The tombstone for an item removed at revision `rev`; `extra` attributes are kept on it. */
export function tombstone(
  names: KeyNames,
  key: Key,
  kind: string,
  rev: number,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return { ...extra, ...keyOf(names, key), kind, rev: rev + 1, [REMOVED]: true };
}

/**
 * Where a new item may be written, given what was read at its key (nothing, or
 * a tombstone): the condition that it is still so, and the new item's revision.
 */
export function vacant(
  names: KeyNames,
  prior: Record<string, unknown> | undefined
): { condition: Record<string, unknown>; rev: number } {
  if (prior === undefined) return { condition: notExists(names), rev: 1 };
  const rev = Number(prior['rev']);
  return {
    condition: {
      ConditionExpression: '#removed = :true AND #rev = :rev',
      ExpressionAttributeNames: { '#removed': REMOVED, '#rev': 'rev' },
      ExpressionAttributeValues: { ':true': true, ':rev': rev },
    },
    rev: rev + 1,
  };
}

/** Nothing live at the key: no item, or a tombstone. */
export function absent(names: KeyNames): Record<string, unknown> {
  return {
    ConditionExpression: 'attribute_not_exists(#pk) OR #removed = :true',
    ExpressionAttributeNames: { '#pk': names.pk, '#removed': REMOVED },
    ExpressionAttributeValues: { ':true': true },
  };
}

export function revIs(rev: number): Record<string, unknown> {
  return {
    ConditionExpression: '#rev = :rev',
    ExpressionAttributeNames: { '#rev': 'rev' },
    ExpressionAttributeValues: { ':rev': rev },
  };
}

/**
 * Where a live slug claim may be written: where no claim is, or over a retired
 * one. Taking over a retired claim drops its redirect; an item taking back one
 * of its own old slugs makes that claim live again.
 */
export function claimable(names: KeyNames): Record<string, unknown> {
  return {
    ConditionExpression: 'attribute_not_exists(#pk) OR #retired = :true',
    ExpressionAttributeNames: { '#pk': names.pk, '#retired': 'retired' },
    ExpressionAttributeValues: { ':true': true },
  };
}

/**
 * The attribute holding an item's incarnation: a random token set when the item
 * is created, kept by every later write, and copied into its slug claims. An
 * item created later with a removed item's id gets a new token, so the removed
 * item's retired claims don't lead to it.
 */
export const TOKEN = 'incarnation';

export function newToken(): string {
  return crypto.randomUUID();
}

/** The record's incarnation; undefined for items written before tokens existed. */
export function tokenOf(rec: Record<string, unknown>): string | undefined {
  const token = rec[TOKEN];
  return typeof token === 'string' ? token : undefined;
}

/** The incarnation attribute to write, if there is one. */
export function withToken(token: string | undefined): Record<string, string> {
  return token === undefined ? {} : { [TOKEN]: token };
}

/** A slug claim: live for the item's current slug, retired for one it has moved from. */
export function claimRecord(
  names: KeyNames,
  key: Key,
  id: string,
  token: string | undefined,
  retired = false
): Record<string, unknown> {
  return {
    ...keyOf(names, key),
    kind: 'slug',
    id,
    ...withToken(token),
    ...(retired ? { retired: true } : {}),
  };
}

/** The slug claim at `key`, read strongly consistent unless `consistent` is false. */
export async function readClaim(
  ctx: Context,
  key: Key,
  consistent = true
): Promise<{ id: string; token: string | undefined; retired: boolean } | undefined> {
  const out = await ctx.client.send(
    new GetCommand({
      TableName: ctx.table,
      Key: keyOf(ctx.names, key),
      ConsistentRead: consistent,
    })
  );
  const id: unknown = out.Item?.['id'];
  if (out.Item === undefined || typeof id !== 'string') return undefined;
  return { id, token: tokenOf(out.Item), retired: out.Item['retired'] === true };
}

/**
 * One write in a transaction, and the error to report when its condition
 * fails. A `term_missing` step names the term it checks.
 */
export type Step =
  | { write: Record<string, unknown>; onFail: StoreError }
  | { write: Record<string, unknown>; onFail: 'term_missing'; term: TermRef };

/**
 * Runs the steps as one transaction. When conditions fail, reports the first
 * failed step's error, so order steps by which error should win; a
 * `term_missing` lists every term whose check failed. A transaction cancelled
 * by a concurrent one is a `conflict`.
 */
export async function transact(
  client: DynamoDBDocumentClient,
  steps: readonly Step[]
): Promise<StoreResult<null>> {
  try {
    await client.send(new TransactWriteCommand({ TransactItems: steps.map((s) => s.write) }));
  } catch (error) {
    const failed = cancelled(error);
    if (failed === undefined) throw error;
    if (failed === 'conflict') return fail('conflict');
    const first = steps[failed.indexOf(true)];
    if (first?.onFail === 'term_missing') {
      const missing: TermRef[] = [];
      steps.forEach((step, i) => {
        if (failed[i] === true && step.onFail === 'term_missing') missing.push(step.term);
      });
      return { ok: false, error: 'term_missing', missing };
    }
    return fail(first?.onFail ?? 'conflict');
  }
  return { ok: true, value: null };
}

/** `now` as a UTC timestamp, so stored times and sort keys share one shape. */
export function utc(now: string): string {
  return requireUtcTimestamp(now, 'now');
}

/** Batch-get rounds before giving up on keys DynamoDB keeps returning unprocessed. */
const BATCH_ATTEMPTS = 5;

/**
 * The records at `keys` (at most 100), read strongly consistent, in no
 * particular order; keys with no item are left out. Unprocessed keys are
 * retried with backoff.
 */
export async function batchGet(
  ctx: Context,
  keys: Record<string, string>[]
): Promise<Record<string, unknown>[]> {
  const found: Record<string, unknown>[] = [];
  let pending = keys;
  for (let attempt = 0; pending.length > 0; attempt += 1) {
    if (attempt === BATCH_ATTEMPTS) {
      throw new Error(`items stayed unprocessed after ${String(BATCH_ATTEMPTS)} batch reads`);
    }
    if (attempt > 0) await sleep(25 * 2 ** attempt);
    const got = await ctx.client.send(
      new BatchGetCommand({
        RequestItems: { [ctx.table]: { Keys: pending, ConsistentRead: true } },
      })
    );
    found.push(...(got.Responses?.[ctx.table] ?? []));
    pending = (got.UnprocessedKeys?.[ctx.table]?.Keys ?? []) as Record<string, string>[];
  }
  return found;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function limitOf(limit: number | undefined, fallback: number): number {
  if (limit === undefined) return fallback;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new RangeError('limit must be an integer from 1 to 100');
  }
  return limit;
}

export function compact<T>(value: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as object)) if (v !== undefined) out[key] = v;
  return out as T;
}

export function fail(error: StoreError): { ok: false; error: StoreError } {
  return { ok: false, error };
}

function errorName(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'name' in error
    ? String(error.name)
    : undefined;
}

export function isConditionFailure(error: unknown): boolean {
  return errorName(error) === 'ConditionalCheckFailedException';
}

/** A single write refused because a transaction in flight holds the same item. */
export function isWriteConflict(error: unknown): boolean {
  return errorName(error) === 'TransactionConflictException';
}

/**
 * For a transaction cancelled by failed conditions: which of its writes failed.
 * `conflict` when a concurrent transaction on the same items cancelled it.
 * Undefined for any other error, which the caller rethrows.
 */
export function cancelled(error: unknown): boolean[] | 'conflict' | undefined {
  if (errorName(error) !== 'TransactionCanceledException') return undefined;
  const reasons = (error as { CancellationReasons?: { Code?: string }[] }).CancellationReasons;
  if (reasons === undefined) return undefined;
  const codes = reasons.map((reason) => reason.Code);
  if (codes.includes('TransactionConflict')) return 'conflict';
  if (!codes.includes('ConditionalCheckFailed')) return undefined;
  return codes.map((code) => code === 'ConditionalCheckFailed');
}
