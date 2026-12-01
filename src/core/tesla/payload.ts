/**
 * Rows built from one vehicle-data reading: the `positions`, `charges` and
 * `cars` columns EVBook writes. The column types follow the migrations; the
 * 0/1 columns are flags.
 */
import type { VehicleData } from "./wire";

type Num = number | null;
type Flag = boolean | null;
type Text = string | null;

/** A `positions` row without its ids. */
export interface PositionAttrs {
  date_at: number;
  latitude: Num;
  longitude: Num;
  speed: Num;
  power: Num;
  odometer: Num;
  elevation: Num;
  ideal_battery_range_km: Num;
  rated_battery_range_km: Num;
  est_battery_range_km: Num;
  battery_level: Num;
  usable_battery_level: Num;
  outside_temp: Num;
  inside_temp: Num;
  fan_status: Num;
  driver_temp_setting: Num;
  passenger_temp_setting: Num;
  is_climate_on: Flag;
  is_rear_defroster_on: Flag;
  is_front_defroster_on: Flag;
  battery_heater: Flag;
  battery_heater_on: Flag;
  battery_heater_no_power: Flag;
  tpms_pressure_fl: Num;
  tpms_pressure_fr: Num;
  tpms_pressure_rl: Num;
  tpms_pressure_rr: Num;
}

/** A `charges` row without its ids. */
export interface ChargeAttrs {
  date_at: number;
  battery_level: Num;
  usable_battery_level: Num;
  charge_energy_added: Num;
  charger_power: Num;
  charger_voltage: Num;
  charger_actual_current: Num;
  charger_phases: Num;
  charger_pilot_current: Num;
  conn_charge_cable: Text;
  fast_charger_present: Flag;
  fast_charger_brand: Text;
  fast_charger_type: Text;
  ideal_battery_range_km: Num;
  rated_battery_range_km: Num;
  not_enough_power_to_heat: Flag;
  battery_heater: Flag;
  battery_heater_on: Flag;
  battery_heater_no_power: Flag;
  outside_temp: Num;
  battery_temp_min: Num;
  battery_temp_max: Num;
}

/** The descriptive `cars` columns a reading can fill in. */
export interface CarAttrs {
  name: Text;
  model: Text;
  trim_badging: Text;
  exterior_color: Text;
  wheel_type: Text;
  spoiler_type: Text;
}

/** When the reading was taken, epoch ms. */
export function snapshotDate(_reading: VehicleData): number {
  throw new Error("clean-room: not implemented");
}

export function createPosition(_reading: VehicleData): PositionAttrs {
  throw new Error("clean-room: not implemented");
}

export function createCharge(_reading: VehicleData): ChargeAttrs {
  throw new Error("clean-room: not implemented");
}

export function identify(_reading: VehicleData): CarAttrs {
  throw new Error("clean-room: not implemented");
}
