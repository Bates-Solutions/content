// An item's working copy: changes saved apart from the item until applied.
// Not exported from the package.
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { workingKey } from './keys.js';
import type { ItemKind, KeyNames } from './keys.js';
import { REMOVED, TOKEN, keyOf, tokenOf, withToken } from './shared.js';
import type { Context, Step } from './shared.js';
import type { WorkingCopy } from './store.js';

/** The attribute holding the working copy on its record. */
export const WORKING = 'working';

/** A random id for each save, so applying can tell whether a newer one landed. */
const SAVE = 'save';

/** The working copy's record, tied to the item's incarnation. */
export function workingRecord(
  ctx: Context,
  kind: ItemKind,
  id: string,
  copy: WorkingCopy<unknown>,
  token: string | undefined
): Record<string, unknown> {
  return {
    ...keyOf(ctx.names, workingKey(ctx.prefix, kind, id)),
    kind: 'working',
    [WORKING]: { ...copy, [SAVE]: crypto.randomUUID() },
    ...withToken(token),
  };
}

/**
 * The item's working copy, strongly consistent, if one of this incarnation
 * (`token`) is there: one left by a removed item with the same id isn't.
 */
export async function readWorking(
  ctx: Context,
  kind: ItemKind,
  id: string,
  token: string | undefined
): Promise<{ copy: WorkingCopy<unknown>; save: string } | undefined> {
  const { client, table, prefix, names } = ctx;
  const out = await client.send(
    new GetCommand({
      TableName: table,
      Key: keyOf(names, workingKey(prefix, kind, id)),
      ConsistentRead: true,
    })
  );
  if (out.Item === undefined || tokenOf(out.Item) !== token) return undefined;
  const { [SAVE]: save, ...copy } = out.Item[WORKING] as Record<string, unknown>;
  return { copy: copy as unknown as WorkingCopy<unknown>, save: String(save) };
}

/** A condition on the item's record: it is there, not removed, and still incarnation `token`. */
export function liveAs(names: KeyNames, token: string | undefined): Record<string, unknown> {
  return token === undefined
    ? {
        ConditionExpression:
          'attribute_exists(#pk) AND attribute_not_exists(#removed) AND attribute_not_exists(#token)',
        ExpressionAttributeNames: { '#pk': names.pk, '#removed': REMOVED, '#token': TOKEN },
      }
    : {
        ConditionExpression: '#token = :token AND attribute_not_exists(#removed)',
        ExpressionAttributeNames: { '#token': TOKEN, '#removed': REMOVED },
        ExpressionAttributeValues: { ':token': token },
      };
}

/**
 * Deletes the item's working copy. With `save` (from {@link readWorking}),
 * only that save of it: a newer autosave that landed meanwhile makes the step
 * fail as a `conflict`.
 */
export function workingDelete(ctx: Context, kind: ItemKind, id: string, save?: string): Step {
  const { table, prefix, names } = ctx;
  const Key = keyOf(names, workingKey(prefix, kind, id));
  if (save === undefined)
    return { write: { Delete: { TableName: table, Key } }, onFail: 'conflict' };
  return {
    write: {
      Delete: {
        TableName: table,
        Key,
        ConditionExpression: '#working.#save = :save',
        ExpressionAttributeNames: { '#working': WORKING, '#save': SAVE },
        ExpressionAttributeValues: { ':save': save },
      },
    },
    onFail: 'conflict',
  };
}

/** The changes with each `null` (a field to clear) as `undefined`, the way `update` takes them. */
export function changesOf(changes: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, v ?? undefined]));
}

/** The changes with each `undefined` as `null`, so they can be stored. */
export function storable(changes: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, v ?? null]));
}
