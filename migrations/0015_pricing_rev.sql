-- Moves on whenever a price input changes: a place's tariff, a session's place,
-- the account's time zone, a car's free Supercharging. Sessions are repriced in
-- batches that read a place's tariff once and price many sessions with it, so a
-- batch that read the inputs before such a change must not write what it
-- computed after it — it would overwrite the newer result, and clear the stale
-- mark the change set. Each cost write checks the revision it read is still
-- the current one (src/db/pricing.ts).
ALTER TABLE settings ADD COLUMN pricing_rev INTEGER NOT NULL DEFAULT 0;
