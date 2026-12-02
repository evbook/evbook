-- Moves on with every change to where the places are (one added, moved or
-- deleted), in the same batch as the change; back to 0 once every drive and
-- charging session has been matched against them again (src/db/geofenceMatch.ts).
-- The re-match writes in chunks after the edit has committed, so a failure part
-- way through used to leave old matches, and costs priced at the old place's
-- tariff, that repeating the edit did not fix: by then the place no longer
-- looked moved. Now the edit's retry, or the next cron run, finishes the job.
ALTER TABLE settings ADD COLUMN geofences_rematch INTEGER NOT NULL DEFAULT 0;
