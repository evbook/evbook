-- When the address repair sweep (src/db/repair.ts) last asked the geocoder about
-- a drive's or charging session's missing address. NULL: never asked.
--
-- The sweep used to take the newest rows still missing an address, every run.
-- A point the geocoder has no answer for (open sea, a border crossing, a road
-- nobody named) never stops missing one, so eight of those among the newest
-- rows took every run's budget, and no older row was ever repaired. Now rows
-- never asked come first, newest first, and a row asked without success waits
-- before it is asked again, behind every row that has waited longer.
ALTER TABLE drives ADD COLUMN address_tried_at INTEGER;
ALTER TABLE charging_processes ADD COLUMN address_tried_at INTEGER;

-- The sweep's lookups, ordered the way it now reads them. Same predicates as
-- the indexes they replace, which db/repair.ts names verbatim.
DROP INDEX IF EXISTS drives_missing_address;
CREATE INDEX drives_missing_address ON drives (address_tried_at, start_date_at DESC)
  WHERE end_date_at IS NOT NULL AND (start_address_id IS NULL OR end_address_id IS NULL);
DROP INDEX IF EXISTS charging_processes_missing_address;
CREATE INDEX charging_processes_missing_address ON charging_processes (address_tried_at, start_date_at DESC)
  WHERE address_id IS NULL;
