import { z } from "zod";

/**
 * Shape of Tesla's `vehicle_data` payload. Field names are kept exactly as the
 * API sends them so recorded API responses can be used verbatim as test
 * fixtures, and so the mapping code below reads like TeslaMate's.
 * Unknown keys are stripped; every known field is optional and nullable.
 */

const num = z.number().nullish();
const bool = z.boolean().nullish();
const str = z.string().nullish();

const DriveState = z.object({
  timestamp: num,
  latitude: num,
  longitude: num,
  speed: num,
  power: num,
  shift_state: str,
  heading: num,
  active_route_destination: str,
  active_route_latitude: num,
  active_route_longitude: num,
  active_route_miles_to_arrival: num,
  active_route_minutes_to_arrival: num,
  active_route_traffic_minutes_delay: num,
  active_route_energy_at_arrival: num,
});

const ChargeState = z.object({
  timestamp: num,
  charging_state: str,
  battery_level: num,
  usable_battery_level: num,
  battery_range: num,
  est_battery_range: num,
  ideal_battery_range: num,
  charge_energy_added: num,
  charger_actual_current: num,
  charger_phases: num,
  charger_pilot_current: num,
  charger_power: num,
  charger_voltage: num,
  conn_charge_cable: str,
  fast_charger_present: bool,
  fast_charger_brand: str,
  fast_charger_type: str,
  not_enough_power_to_heat: bool,
  battery_heater_on: bool,
  charge_limit_soc: num,
  charge_port_door_open: bool,
  time_to_full_charge: num,
  scheduled_charging_start_time: num,
  charge_rate: num,
  scheduled_charging_pending: bool,
  trip_charging: bool,
});

const ClimateState = z.object({
  timestamp: num,
  outside_temp: num,
  inside_temp: num,
  is_preconditioning: bool,
  climate_keeper_mode: str,
  battery_heater: bool,
  battery_heater_no_power: bool,
  fan_status: num,
  is_climate_on: bool,
  driver_temp_setting: num,
  passenger_temp_setting: num,
  is_rear_defroster_on: bool,
  is_front_defroster_on: bool,
  cabin_overheat_protection: str,
  cabin_overheat_protection_actively_cooling: bool,
  auto_seat_climate_left: bool,
  auto_seat_climate_right: bool,
  auto_steering_wheel_heat: bool,
});

const SoftwareUpdate = z.object({
  status: str,
  version: str,
  download_perc: num,
  install_perc: num,
});

const VehicleStateObj = z.object({
  timestamp: num,
  odometer: num,
  car_version: str,
  locked: bool,
  sentry_mode: bool,
  is_user_present: bool,
  service_mode: bool,
  df: num,
  pf: num,
  dr: num,
  pr: num,
  ft: num,
  rt: num,
  fd_window: num,
  fp_window: num,
  rd_window: num,
  rp_window: num,
  tpms_pressure_fl: num,
  tpms_pressure_fr: num,
  tpms_pressure_rl: num,
  tpms_pressure_rr: num,
  tpms_soft_warning_fl: bool,
  tpms_soft_warning_fr: bool,
  tpms_soft_warning_rl: bool,
  tpms_soft_warning_rr: bool,
  tpms_hard_warning_fl: bool,
  tpms_hard_warning_fr: bool,
  tpms_hard_warning_rl: bool,
  tpms_hard_warning_rr: bool,
  /** The recommended cold pressure for each axle, bar. */
  tpms_rcp_front_value: num,
  tpms_rcp_rear_value: num,
  dashcam_state: str,
  software_update: SoftwareUpdate.nullish(),
});

const VehicleConfig = z.object({
  car_type: str,
  trim_badging: str,
  exterior_color: str,
  wheel_type: str,
  spoiler_type: str,
  car_special_type: str,
});

/**
 * Pack readings `vehicle_data` does not carry. Tesla's own API has nothing on the
 * temperature of the battery — only whether its heater is running — but sources
 * that log the car over CAN or a fleet feed do, and it is what explains a cold
 * session's missing kilowatts. Kept in a block of its own rather than added to
 * the blocks above, so those stay a faithful mirror of the API and a recorded
 * response can still be used verbatim as a fixture.
 */
const PackState = z.object({
  timestamp: num,
  /** Coldest and warmest module, °C. */
  temp_min: num,
  temp_max: num,
});

export const VehicleData = z.object({
  id: num,
  vehicle_id: num,
  vin: str,
  display_name: str,
  state: str,
  drive_state: DriveState.nullish(),
  charge_state: ChargeState.nullish(),
  climate_state: ClimateState.nullish(),
  vehicle_state: VehicleStateObj.nullish(),
  vehicle_config: VehicleConfig.nullish(),
  pack_state: PackState.nullish(),
});

export type VehicleData = z.infer<typeof VehicleData>;

export function parseVehicleData(raw: unknown): VehicleData | null {
  const parsed = VehicleData.safeParse(raw);
  return parsed.success ? parsed.data : null;
}
