-- Lookups by address. The POI and address repair sweeps find every drive end
-- and charging session pinned to an address (src/db/repair.ts `endpointsAt`),
-- and an import or the places page finds the addresses near a point. Without
-- these each was a scan of the whole table — on D1, billed by the row read,
-- several times per address every ten minutes.
CREATE INDEX IF NOT EXISTS drives_start_address_id ON drives (start_address_id) WHERE start_address_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS drives_end_address_id ON drives (end_address_id) WHERE end_address_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS charging_processes_address_id ON charging_processes (address_id) WHERE address_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS addresses_latitude_longitude ON addresses (latitude, longitude);
