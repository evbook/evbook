import { applyD1Migrations } from "cloudflare:test";
import { suiteEnv as env } from "./workerd-env";

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
