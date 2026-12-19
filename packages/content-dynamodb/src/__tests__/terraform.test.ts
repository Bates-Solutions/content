// terraform/content-table validates key_names against its own copy of the
// store's reserved names; a name only the store refuses would pass Terraform,
// create a table that can't be re-keyed, and fail at the first store call.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { RESERVED_KEY_NAMES } from '../store.js';

const variables = fileURLToPath(
  new URL('../../../../terraform/content-table/variables.tf', import.meta.url)
);

describe('terraform/content-table', () => {
  it('refuses the same key names as the store', () => {
    const source = readFileSync(variables, 'utf8');
    const block = /RESERVED_KEY_NAMES[\s\S]*?setintersection\([\s\S]*?\],\s*\[([\s\S]*?)\]/.exec(
      source
    );
    expect(block, 'the reserved-name validation in variables.tf').not.toBeNull();
    const names = [...(block?.[1] ?? '').matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    expect([...names].sort()).toEqual([...RESERVED_KEY_NAMES].sort());
  });
});
