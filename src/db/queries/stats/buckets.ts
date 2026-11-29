/** Time axes the analytics share. */

export const DAY_MS = 86_400_000;

/** Bucket widths a time axis reads well at, smallest first. */
const BUCKET_WIDTHS = [
  5 * 60_000,
  15 * 60_000,
  30 * 60_000,
  3_600_000,
  3 * 3_600_000,
  6 * 3_600_000,
  12 * 3_600_000,
  86_400_000,
  7 * 86_400_000,
];

/** The narrowest readable bucket that keeps the window under `points` buckets. */
export function bucketWidthFor(from: number, to: number, points: number): number {
  const span = Math.max(1, to - from);
  return BUCKET_WIDTHS.find((width) => span / width <= points) ?? BUCKET_WIDTHS[BUCKET_WIDTHS.length - 1]!;
}
