/**
 * A LIKE pattern that finds `text` anywhere, with `%` and `_` in it taken
 * literally: searching for "50%" finds "50%", not every label with a 50 in it.
 * Use it with `LIKE ? ESCAPE '\'` (`LIKE_CONTAINS`).
 */
export function containsPattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

/** The comparison `containsPattern` is written for. */
export const LIKE_CONTAINS = "LIKE ? ESCAPE '\\'";
