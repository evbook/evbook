import { isAbsolute, relative, resolve, sep } from "node:path";

/**
 * Resolves `path` under `root` (both taken absolute), or null when it lands
 * on the root itself or anywhere outside it. Decided on the relative path, not
 * a string prefix: a prefix check waves through a sibling that merely starts
 * with the same name (`client-secret` beside `client`), and breaks outright on
 * a root spelled `.`, `/` or with a trailing slash.
 */
export function resolveInside(root: string, path: string): string | null {
  const base = resolve(root);
  // `path` may start with "/" (a URL path); keep it relative to the root.
  const resolved = resolve(base, `.${sep}${path}`);
  const rel = relative(base, resolved);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return resolved;
}
