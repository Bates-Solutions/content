/**
 * An ISO 8601 date and time with an explicit `Z` or `±hh:mm` offset. A time
 * without one (what a `datetime-local` input gives) would be read in the
 * server's own timezone, so it is refused rather than guessed.
 */
const ISO_WITH_OFFSET =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](\d{2}):(\d{2}))$/;

/**
 * Whether the date and time as written exist: Date.parse rolls `02-30` over to
 * March and `24:00` over to the next day instead of refusing them. V8 already
 * refuses minute or second 60 and an offset over 23:59; the checks here keep
 * that true on every engine, since the spec leaves invalid dates to each one.
 */
function exists(parts: RegExpExecArray): boolean {
  const n = (i: number): number => Number(parts[i] ?? '0');
  const [year, month, day, hour, minute, second] = [n(1), n(2), n(3), n(4), n(5), n(6)];
  // setUTCFullYear, unlike Date.UTC, keeps years 0 to 99 as written.
  const at = new Date(0);
  at.setUTCFullYear(year, month - 1, day);
  at.setUTCHours(hour, minute, second);
  return (
    at.getUTCFullYear() === year &&
    at.getUTCMonth() === month - 1 &&
    at.getUTCDate() === day &&
    at.getUTCHours() === hour &&
    at.getUTCMinutes() === minute &&
    at.getUTCSeconds() === second &&
    n(7) <= 23 &&
    n(8) <= 59
  );
}

/**
 * Parses an ISO 8601 timestamp with an offset and returns it in UTC
 * (`2026-12-10T08:00:00.000Z`), so stored times sort correctly as strings.
 * Returns undefined for anything else, including a date or time that doesn't
 * exist, such as `2026-02-30` or `24:00`.
 */
export function toUtcTimestamp(value: string): string | undefined {
  const parts = ISO_WITH_OFFSET.exec(value);
  if (parts === null || !exists(parts)) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

/**
 * Like {@link toUtcTimestamp}, for a value that must be valid: throws a
 * `RangeError` naming the field instead of returning undefined.
 */
export function requireUtcTimestamp(value: string, name: string): string {
  const utc = toUtcTimestamp(value);
  if (utc === undefined) {
    throw new RangeError(`${name} must be an ISO 8601 timestamp with an offset, got ${value}`);
  }
  return utc;
}
