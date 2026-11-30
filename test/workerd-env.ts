import { env, type D1Migration } from "cloudflare:test";

/**
 * `cloudflare:test`'s `env` with what vitest.config.ts binds for the suite on
 * top of wrangler.jsonc: the documents bucket (a deploy only gets one where R2
 * is enabled) and the migrations to apply. Said here rather than added to
 * `Cloudflare.Env`, which the Durable Object classes are typed against too.
 */
export const suiteEnv = env as typeof env & { BLOBS: R2Bucket; TEST_MIGRATIONS: D1Migration[] };
