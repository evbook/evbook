-- Drives and charging sessions by when they ended. The hidden-event sweep
-- (src/db/hiddenEvents.ts) asks every ten minutes for each car's events that
-- end after a point in the last few hours; through the start-date index alone
-- that was a scan of the car's whole history, billed by the row read on D1.
CREATE INDEX IF NOT EXISTS drives_car_id_end_date_at ON drives (car_id, end_date_at);
CREATE INDEX IF NOT EXISTS charging_processes_car_id_end_date_at ON charging_processes (car_id, end_date_at);
