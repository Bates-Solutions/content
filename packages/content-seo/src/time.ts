import { toUtcTimestamp } from '@bates-solutions/content-core';

/**
 * An ISO 8601 timestamp with a `Z` or `±hh:mm` offset, in UTC. A time without
 * an offset would be read in the server's timezone and change the output from
 * host to host, so it throws a `RangeError`, as content-core refuses it.
 */
export function requireUtc(value: string, name: string): string {
  const utc = toUtcTimestamp(value);
  if (utc === undefined) {
    throw new RangeError(`${name} must be an ISO 8601 timestamp with an offset, got ${value}`);
  }
  return utc;
}
