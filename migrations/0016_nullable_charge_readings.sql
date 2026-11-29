-- A charge sample's energy counter, power and ideal range may be unknown.
--
-- They were NOT NULL, as in TeslaMate, so a reading a car does not report was
-- stored as 0. A Pleos car reports none of the three, a Škoda or Volvo often no
-- power, and 0 kW integrates to 0 kWh: the session was priced as if it drew
-- nothing, as a firm figure. Absent is not zero. SQLite cannot drop a NOT NULL,
-- so the table is rebuilt; nothing references `charges` by foreign key, so the
-- rebuild is a plain copy, columns in their existing order.
CREATE TABLE charges_new (
  id INTEGER PRIMARY KEY,
  charging_process_id INTEGER NOT NULL REFERENCES charging_processes(id) ON DELETE CASCADE,
  date_at INTEGER NOT NULL,
  battery_level INTEGER,
  usable_battery_level INTEGER,
  charge_energy_added REAL,
  charger_power INTEGER,
  charger_voltage INTEGER,
  charger_actual_current INTEGER,
  charger_phases INTEGER,
  charger_pilot_current INTEGER,
  conn_charge_cable TEXT,
  fast_charger_present INTEGER,
  fast_charger_brand TEXT,
  fast_charger_type TEXT,
  ideal_battery_range_km REAL,
  rated_battery_range_km REAL,
  not_enough_power_to_heat INTEGER,
  battery_heater INTEGER,
  battery_heater_on INTEGER,
  battery_heater_no_power INTEGER,
  outside_temp REAL,
  battery_temp_min REAL,
  battery_temp_max REAL,
  import_id INTEGER
);
INSERT INTO charges_new (id, charging_process_id, date_at, battery_level, usable_battery_level, charge_energy_added,
  charger_power, charger_voltage, charger_actual_current, charger_phases, charger_pilot_current, conn_charge_cable,
  fast_charger_present, fast_charger_brand, fast_charger_type, ideal_battery_range_km, rated_battery_range_km,
  not_enough_power_to_heat, battery_heater, battery_heater_on, battery_heater_no_power, outside_temp,
  battery_temp_min, battery_temp_max, import_id)
SELECT id, charging_process_id, date_at, battery_level, usable_battery_level, charge_energy_added,
  charger_power, charger_voltage, charger_actual_current, charger_phases, charger_pilot_current, conn_charge_cable,
  fast_charger_present, fast_charger_brand, fast_charger_type, ideal_battery_range_km, rated_battery_range_km,
  not_enough_power_to_heat, battery_heater, battery_heater_on, battery_heater_no_power, outside_temp,
  battery_temp_min, battery_temp_max, import_id
FROM charges;
DROP TABLE charges;
ALTER TABLE charges_new RENAME TO charges;
CREATE INDEX charges_charging_process_id_date_at ON charges (charging_process_id, date_at);
CREATE INDEX charges_import_id ON charges (import_id) WHERE import_id IS NOT NULL;

-- A Pleos car never reports power or the energy counter, so its stored zeros
-- are all unknowns, and so is the 0 kWh its sessions integrated to. Those
-- sessions are queued to be priced again: unpriced now, not just the fee.
-- (A Škoda's or Volvo's zero may be real — plugged in, not charging — so
-- theirs stay as they are.)
UPDATE charges SET
  charge_energy_added = NULLIF(charge_energy_added, 0),
  charger_power = NULLIF(charger_power, 0),
  ideal_battery_range_km = NULLIF(ideal_battery_range_km, 0)
WHERE charging_process_id IN
  (SELECT cp.id FROM charging_processes cp JOIN cars c ON c.id = cp.car_id WHERE c.provider = 'pleos');
UPDATE settings SET pricing_rev = pricing_rev + 1 WHERE id = 1;
UPDATE charging_processes SET
  charge_energy_used = NULL,
  cost_stale = CASE WHEN end_date_at IS NOT NULL AND (cost_source IS NULL OR cost_source <> 'manual')
    THEN 1 ELSE cost_stale END
WHERE charge_energy_used = 0 AND car_id IN (SELECT id FROM cars WHERE provider = 'pleos');
