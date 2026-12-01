import { jwtClaims } from "../provider/jwt";
import { teslaIssuer } from "./issuer";

/** Derive the OAuth issuer URL from an access token's `iss` claim (handles EU/CN accounts). */
export function issuerFromAccessToken(accessToken: string): string {
  return teslaIssuer(jwtClaims(accessToken)?.iss);
}

/** Map the issuer to the Owner API host (China accounts use a separate cloud). */
export function apiHostFromIssuer(issuer: string): string {
  try {
    const host = new URL(issuer).host;
    if (host.endsWith(".cn")) return "https://owner-api.vn.cloud.tesla.cn";
  } catch {
    // fall through to default
  }
  return "https://owner-api.teslamotors.com";
}
