import { milesToKm, mphToKmh } from "../convert";
import type { VehicleData } from "./wire";

/** The car's own timestamp for this snapshot, in epoch ms. */
export function snapshotDate(v: VehicleData): number {
  return v.drive_state?.timestamp ?? v.vehicle_state?.timestamp ?? Date.now();
}

export interface PositionAttrs {
  date_at: number;
  latitude: number | null;
  longitude: number | null;
  speed: number | null;
  power: number | null;
  odometer: number | null;
  elevation: number | null;
  ideal_battery_range_km: number | null;
  rated_battery_range_km: number | null;
  est_battery_range_km: number | null;
  battery_level: number | null;
  usable_battery_level: number | null;
  outside_temp: number | null;
  inside_temp: number | null;
  fan_status: number | null;
  driver_temp_setting: number | null;
  passenger_temp_setting: number | null;
  is_climate_on: boolean | null;
  is_rear_defroster_on: boolean | null;
  is_front_defroster_on: boolean | null;
  battery_heater: boolean | null;
  battery_heater_on: boolean | null;
  battery_heater_no_power: boolean | null;
  tpms_pressure_fl: number | null;
  tpms_pressure_fr: number | null;
  tpms_pressure_rl: number | null;
  tpms_pressure_rr: number | null;
}

/** Port of TeslaMate's create_position/2. Telemetry is converted to SI here. */
export function createPosition(v: VehicleData): PositionAttrs {
  const d = v.drive_state;
  const c = v.charge_state;
  const cl = v.climate_state;
  const vs = v.vehicle_state;
  return {
    date_at: snapshotDate(v),
    latitude: d?.latitude ?? null,
    longitude: d?.longitude ?? null,
    speed: mphToKmh(d?.speed),
    power: d?.power ?? null,
    odometer: milesToKm(vs?.odometer, 6),
    // No Tesla endpoint reports altitude. `Repo.enrichElevations` fills this in
    // from a terrain service when the drive closes, which is why it is written
    // null here rather than left out of the row.
    elevation: null,
    ideal_battery_range_km: milesToKm(c?.ideal_battery_range, 2),
    rated_battery_range_km: milesToKm(c?.battery_range, 2),
    est_battery_range_km: milesToKm(c?.est_battery_range, 2),
    battery_level: c?.battery_level ?? null,
    usable_battery_level: c?.usable_battery_level ?? null,
    outside_temp: cl?.outside_temp ?? null,
    inside_temp: cl?.inside_temp ?? null,
    fan_status: cl?.fan_status ?? null,
    driver_temp_setting: cl?.driver_temp_setting ?? null,
    passenger_temp_setting: cl?.passenger_temp_setting ?? null,
    is_climate_on: cl?.is_climate_on ?? null,
    is_rear_defroster_on: cl?.is_rear_defroster_on ?? null,
    is_front_defroster_on: cl?.is_front_defroster_on ?? null,
    battery_heater: cl?.battery_heater ?? null,
    battery_heater_on: c?.battery_heater_on ?? null,
    battery_heater_no_power: cl?.battery_heater_no_power ?? null,
    tpms_pressure_fl: vs?.tpms_pressure_fl ?? null,
    tpms_pressure_fr: vs?.tpms_pressure_fr ?? null,
    tpms_pressure_rl: vs?.tpms_pressure_rl ?? null,
    tpms_pressure_rr: vs?.tpms_pressure_rr ?? null,
  };
}

export interface ChargeAttrs {
  date_at: number;
  battery_heater: boolean | null;
  battery_heater_on: boolean | null;
  battery_heater_no_power: boolean | null;
  battery_level: number | null;
  usable_battery_level: number | null;
  charge_energy_added: number | null;
  charger_actual_current: number | null;
  charger_phases: number | null;
  charger_pilot_current: number | null;
  charger_power: number | null;
  charger_voltage: number | null;
  conn_charge_cable: string | null;
  fast_charger_present: boolean | null;
  fast_charger_brand: string | null;
  fast_charger_type: string | null;
  ideal_battery_range_km: number | null;
  rated_battery_range_km: number | null;
  not_enough_power_to_heat: boolean | null;
  outside_temp: number | null;
  battery_temp_min: number | null;
  battery_temp_max: number | null;
}

/**
 * Port of TeslaMate's insert_charge attrs, plus the pack temperatures TeslaMate
 * has no source for. TeslaMate stores a missing energy counter, power or ideal
 * range as 0; here it stays null (migration 0016): a car that does not report
 * power did not charge at 0 kW.
 */
export function createCharge(v: VehicleData): ChargeAttrs {
  const c = v.charge_state;
  const cl = v.climate_state;
  const p = v.pack_state;
  return {
    date_at: c?.timestamp ?? snapshotDate(v),
    battery_heater: cl?.battery_heater ?? null,
    battery_heater_on: c?.battery_heater_on ?? null,
    battery_heater_no_power: cl?.battery_heater_no_power ?? null,
    battery_level: c?.battery_level ?? null,
    usable_battery_level: c?.usable_battery_level ?? null,
    charge_energy_added: c?.charge_energy_added ?? null,
    charger_actual_current: c?.charger_actual_current ?? null,
    charger_phases: c?.charger_phases ?? null,
    charger_pilot_current: c?.charger_pilot_current ?? null,
    charger_power: c?.charger_power ?? null,
    charger_voltage: c?.charger_voltage ?? null,
    conn_charge_cable: c?.conn_charge_cable ?? null,
    fast_charger_present: c?.fast_charger_present ?? null,
    fast_charger_brand: c?.fast_charger_brand ?? null,
    fast_charger_type: c?.fast_charger_type ?? null,
    ideal_battery_range_km: milesToKm(c?.ideal_battery_range, 2),
    rated_battery_range_km: milesToKm(c?.battery_range, 2),
    not_enough_power_to_heat: c?.not_enough_power_to_heat ?? null,
    outside_temp: cl?.outside_temp ?? null,
    battery_temp_min: p?.temp_min ?? null,
    battery_temp_max: p?.temp_max ?? null,
  };
}

export interface CarAttrs {
  model: string | null;
  trim_badging: string | null;
  exterior_color: string | null;
  wheel_type: string | null;
  spoiler_type: string | null;
  name: string | null;
}

/** Port of TeslaMate's identify/1 (model letter from car_type). */
export function identify(v: VehicleData): CarAttrs {
  const cfg = v.vehicle_config;
  const carType = cfg?.car_type ?? null;
  const model = carType ? (MODEL_BY_CAR_TYPE[carType.toLowerCase()] ?? null) : null;
  return {
    model,
    trim_badging: cfg?.trim_badging ?? null,
    exterior_color: cfg?.exterior_color ?? null,
    wheel_type: cfg?.wheel_type ?? null,
    spoiler_type: cfg?.spoiler_type ?? null,
    name: v.display_name ?? null,
  };
}

const MODEL_BY_CAR_TYPE: Record<string, string> = {
  models: "S",
  models2: "S",
  modelx: "X",
  model3: "3",
  modely: "Y",
};
