/**
 * Rows built from one vehicle-data reading: the `positions`, `charges` and
 * `cars` columns EVBook writes. The column types follow the migrations; the
 * 0/1 columns are flags.
 *
 * Every mapping is a pure function of the reading (plus the clock, only when the
 * reading carries no timestamp) and never fails: any block or field may be
 * missing. A value the reading does not carry is null, never 0, "" or false.
 * Miles and mph become km and km/h; everything else is copied as reported.
 */
import { milesToKm, mphToKmh } from "../convert";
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

/** Odometer decimals: enough that another make's km survive the trip through miles. */
const ODOMETER_DECIMALS = 6;
/** Range decimals. */
const RANGE_DECIMALS = 2;

/** `undefined` (an absent field) becomes null; everything else is copied as is. */
function orNull<T>(value: T | null | undefined): T | null {
  return value ?? null;
}

/**
 * When the reading was taken, epoch ms: the drive state's timestamp, else the
 * vehicle state's, else now.
 */
export function snapshotDate(reading: VehicleData): number {
  return readingTime(reading) ?? Date.now();
}

/** The time a reading carries: the drive state's timestamp, else the vehicle state's; null when it has none. */
export function readingTime(reading: VehicleData): number | null {
  return reading.drive_state?.timestamp ?? reading.vehicle_state?.timestamp ?? null;
}

/** The `positions` row a reading describes, without its ids. Exactly the table's columns. */
export function createPosition(reading: VehicleData): PositionAttrs {
  const drive = reading.drive_state;
  const charge = reading.charge_state;
  const climate = reading.climate_state;
  const vehicle = reading.vehicle_state;
  return {
    date_at: snapshotDate(reading),
    latitude: orNull(drive?.latitude),
    longitude: orNull(drive?.longitude),
    speed: mphToKmh(drive?.speed),
    power: orNull(drive?.power),
    odometer: milesToKm(vehicle?.odometer, ODOMETER_DECIMALS),
    // Tesla reports no altitude; terrain lookup fills it in when a drive closes.
    elevation: null,
    ideal_battery_range_km: milesToKm(charge?.ideal_battery_range, RANGE_DECIMALS),
    rated_battery_range_km: milesToKm(charge?.battery_range, RANGE_DECIMALS),
    est_battery_range_km: milesToKm(charge?.est_battery_range, RANGE_DECIMALS),
    battery_level: orNull(charge?.battery_level),
    usable_battery_level: orNull(charge?.usable_battery_level),
    outside_temp: orNull(climate?.outside_temp),
    inside_temp: orNull(climate?.inside_temp),
    fan_status: orNull(climate?.fan_status),
    driver_temp_setting: orNull(climate?.driver_temp_setting),
    passenger_temp_setting: orNull(climate?.passenger_temp_setting),
    is_climate_on: orNull(climate?.is_climate_on),
    is_rear_defroster_on: orNull(climate?.is_rear_defroster_on),
    is_front_defroster_on: orNull(climate?.is_front_defroster_on),
    battery_heater: orNull(climate?.battery_heater),
    battery_heater_on: orNull(charge?.battery_heater_on),
    battery_heater_no_power: orNull(climate?.battery_heater_no_power),
    tpms_pressure_fl: orNull(vehicle?.tpms_pressure_fl),
    tpms_pressure_fr: orNull(vehicle?.tpms_pressure_fr),
    tpms_pressure_rl: orNull(vehicle?.tpms_pressure_rl),
    tpms_pressure_rr: orNull(vehicle?.tpms_pressure_rr),
  };
}

/**
 * The `charges` sample a reading describes, without its ids. Timed by the charge
 * state's own timestamp when it has one.
 */
export function createCharge(reading: VehicleData): ChargeAttrs {
  const charge = reading.charge_state;
  const climate = reading.climate_state;
  const pack = reading.pack_state;
  return {
    date_at: charge?.timestamp ?? snapshotDate(reading),
    battery_level: orNull(charge?.battery_level),
    usable_battery_level: orNull(charge?.usable_battery_level),
    charge_energy_added: orNull(charge?.charge_energy_added),
    charger_power: orNull(charge?.charger_power),
    charger_voltage: orNull(charge?.charger_voltage),
    charger_actual_current: orNull(charge?.charger_actual_current),
    charger_phases: orNull(charge?.charger_phases),
    charger_pilot_current: orNull(charge?.charger_pilot_current),
    conn_charge_cable: orNull(charge?.conn_charge_cable),
    fast_charger_present: orNull(charge?.fast_charger_present),
    fast_charger_brand: orNull(charge?.fast_charger_brand),
    fast_charger_type: orNull(charge?.fast_charger_type),
    ideal_battery_range_km: milesToKm(charge?.ideal_battery_range, RANGE_DECIMALS),
    rated_battery_range_km: milesToKm(charge?.battery_range, RANGE_DECIMALS),
    not_enough_power_to_heat: orNull(charge?.not_enough_power_to_heat),
    battery_heater: orNull(climate?.battery_heater),
    battery_heater_on: orNull(charge?.battery_heater_on),
    battery_heater_no_power: orNull(climate?.battery_heater_no_power),
    outside_temp: orNull(climate?.outside_temp),
    battery_temp_min: orNull(pack?.temp_min),
    battery_temp_max: orNull(pack?.temp_max),
  };
}

/**
 * Tesla's `car_type` to the model letter, case-insensitively. The same pairs
 * `carTypeFromVin` (`shared/vin.ts`) gives an import.
 */
const teslaModelNameByCarType: Readonly<Record<string, string>> = {
  models: "S",
  models2: "S",
  modelx: "X",
  model3: "3",
  modely: "Y",
};

/** The model letter for a `car_type`, or null when it is missing or not one of the four. */
export function modelFromCarType(carType: string | null | undefined): string | null {
  if (carType == null) return null;
  const key = carType.toLowerCase();
  return Object.hasOwn(teslaModelNameByCarType, key) ? teslaModelNameByCarType[key]! : null;
}

/**
 * The descriptive `cars` columns a reading fills in. A null means unknown: the
 * write layer keeps what it stored before.
 */
export function identify(reading: VehicleData): CarAttrs {
  const config = reading.vehicle_config;
  return {
    name: orNull(reading.display_name),
    model: modelFromCarType(config?.car_type),
    trim_badging: orNull(config?.trim_badging),
    exterior_color: orNull(config?.exterior_color),
    wheel_type: orNull(config?.wheel_type),
    spoiler_type: orNull(config?.spoiler_type),
  };
}
