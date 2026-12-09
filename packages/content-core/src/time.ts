/**
 * An ISO 8601 date and time with an explicit `Z` or `±hh:mm` offset. A time
 * without one (what a `datetime-local` input gives) would be read in the
 * server's own timezone, so it is refused rather than guessed.
 */
const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Parses an ISO 8601 timestamp with an offset and returns it in UTC
 * (`2026-12-10T08:00:00.000Z`), so stored times sort correctly as strings.
 * Returns undefined for anything else.
 */
export function toUtcTimestamp(value: string): string | undefined {
  if (!ISO_WITH_OFFSET.test(value)) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

/** Like {@link toUtcTimestamp}, for a caller's clock: a bad value is a bug, so it throws. */
export function requireUtcTimestamp(value: string, name: string): string {
  const utc = toUtcTimestamp(value);
  if (utc === undefined) {
    throw new RangeError(`${name} must be an ISO 8601 timestamp with an offset, got ${value}`);
  }
  return utc;
}
