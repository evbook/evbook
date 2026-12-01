const TESLA_GLOBAL_ISSUER = "https://auth.tesla.com/oauth2/v3";

/**
 * The hosts Tesla issues Owner API tokens from: the global one and China's.
 * The token is pasted by whoever is signed in and nothing verifies its
 * signature, so its `iss` is only trusted to pick between these — any other
 * host would have the server POST the refresh token wherever the claim says.
 */
const TESLA_ISSUER_HOSTS = new Set(["auth.tesla.com", "auth.tesla.cn"]);

/**
 * `issuer` when it is an `https://` URL on one of Tesla's issuer hosts,
 * normalised to origin and path without a trailing slash; the global issuer
 * otherwise. `TESLA_AUTH_ISSUER` is the way to point the app anywhere else.
 */
export function teslaIssuer(issuer: unknown): string {
  if (typeof issuer !== "string") return TESLA_GLOBAL_ISSUER;
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    return TESLA_GLOBAL_ISSUER;
  }
  // `host` rather than `hostname`, so an explicit port is refused too; and
  // the URL parser has already moved anything before an `@` out of the host.
  if (url.protocol !== "https:" || !TESLA_ISSUER_HOSTS.has(url.host)) return TESLA_GLOBAL_ISSUER;
  return `${url.origin}${url.pathname}`.replace(/\/$/, "");
}
