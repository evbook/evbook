/**
 * A rolling one-hour request guard, for a provider that keeps its own cap
 * below the maker's (docs/providers.md, `pace.ts`). The caller keeps the send
 * times; these only read them.
 */

const HOUR = 60 * 60_000;

/** The send times still inside the last hour, oldest first. */
export function prune(sent: readonly number[], now: number): number[] {
  return sent.filter((t) => t > now - HOUR && t <= now).sort((a, b) => a - b);
}

/** How long until `count` more requests fit under `cap` an hour: 0 when they do now. */
export function budgetWaitMs(sent: readonly number[], now: number, cap: number, count = 1): number {
  const recent = prune(sent, now);
  const over = recent.length + count - cap;
  if (over <= 0) return 0;
  // The oldest `over` requests have to leave the window first.
  const leaving = recent[Math.min(over, recent.length) - 1];
  return leaving === undefined ? HOUR : leaving + HOUR - now;
}
