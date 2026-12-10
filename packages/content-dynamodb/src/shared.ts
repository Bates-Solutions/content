// Helpers the article, page and term repositories share. Not exported from the package.
import { TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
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

export function revIs(rev: number): Record<string, unknown> {
  return {
    ConditionExpression: '#rev = :rev',
    ExpressionAttributeNames: { '#rev': 'rev' },
    ExpressionAttributeValues: { ':rev': rev },
  };
}

export function claimedBy(id: string): Record<string, unknown> {
  return {
    ConditionExpression: '#id = :id',
    ExpressionAttributeNames: { '#id': 'id' },
    ExpressionAttributeValues: { ':id': id },
  };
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
