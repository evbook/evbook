import { milesToKm } from "../core/convert";
import { snapshotDate } from "../core/tesla/payload";
import { createTyreReading, tyreReadingOf } from "../core/tesla/tyres";
import type { VehicleData } from "../core/tesla/wire";
import type { CarSummaryDto } from "@shared/api-types";
import { tyreStates } from "@shared/tyres";

/**
 * The summary fields EVBook reads from the latest reading beyond the basic
 * car state: climate and charger detail, tyre warnings and statuses, each
 * door and window, the active route. In the order the summary lists them.
 */
export type SummaryExtras = Pick<
  CarSummaryDto,
  | "driverTempSetting"
  | "chargerVoltage"
  | "chargerCurrent"
  | "chargerPhases"
  | "tpmsSoftWarningFl"
  | "tpmsSoftWarningFr"
  | "tpmsSoftWarningRl"
  | "tpmsSoftWarningRr"
  | "tyres"
  | "dataAt"
  | "doorDfOpen"
  | "doorPfOpen"
  | "doorDrOpen"
  | "doorPrOpen"
  | "windowFdOpen"
  | "windowFpOpen"
  | "windowRdOpen"
  | "windowRpOpen"
  | "chargeRateKmh"
  | "connChargeCable"
  | "batteryHeater"
  | "cabinOverheatProtection"
  | "copActivelyCooling"
  | "passengerTempSetting"
  | "autoSeatClimateLeft"
  | "autoSeatClimateRight"
  | "autoSteeringWheelHeat"
  | "dashcamState"
  | "scheduledChargingPending"
  | "tripCharging"
  | "activeRoute"
>;

export function summaryExtras(v: VehicleData | null): SummaryExtras {
  const c = v?.charge_state;
  const cl = v?.climate_state;
  const vs = v?.vehicle_state;
  const d = v?.drive_state;

  const activeRoute = d?.active_route_destination
    ? {
        destination: d.active_route_destination,
        minutesToArrival: d.active_route_minutes_to_arrival ?? null,
        distanceKm: milesToKm(d.active_route_miles_to_arrival, 1),
        trafficMinutesDelay: d.active_route_traffic_minutes_delay ?? null,
        energyAtArrival: d.active_route_energy_at_arrival ?? null,
      }
    : null;

  return {
    driverTempSetting: cl?.driver_temp_setting ?? null,
    chargerVoltage: c?.charger_voltage ?? null,
    chargerCurrent: c?.charger_actual_current ?? null,
    chargerPhases: c?.charger_phases ?? null,
    tpmsSoftWarningFl: vs?.tpms_soft_warning_fl ?? null,
    tpmsSoftWarningFr: vs?.tpms_soft_warning_fr ?? null,
    tpmsSoftWarningRl: vs?.tpms_soft_warning_rl ?? null,
    tpmsSoftWarningRr: vs?.tpms_soft_warning_rr ?? null,
    tyres: tyreStatesOf(v),
    dataAt: v ? snapshotDate(v) : null,
    doorDfOpen: openOrNull(vs?.df),
    doorPfOpen: openOrNull(vs?.pf),
    doorDrOpen: openOrNull(vs?.dr),
    doorPrOpen: openOrNull(vs?.pr),
    windowFdOpen: openOrNull(vs?.fd_window),
    windowFpOpen: openOrNull(vs?.fp_window),
    windowRdOpen: openOrNull(vs?.rd_window),
    windowRpOpen: openOrNull(vs?.rp_window),
    chargeRateKmh: milesToKm(c?.charge_rate, 1),
    // "<invalid>" is what an unplugged car reports, not a cable type.
    connChargeCable: c?.conn_charge_cable && c.conn_charge_cable !== "<invalid>" ? c.conn_charge_cable : null,
    batteryHeater: c?.battery_heater_on ?? cl?.battery_heater ?? null,
    cabinOverheatProtection: cl?.cabin_overheat_protection ?? null,
    copActivelyCooling: cl?.cabin_overheat_protection_actively_cooling ?? null,
    passengerTempSetting: cl?.passenger_temp_setting ?? null,
    autoSeatClimateLeft: cl?.auto_seat_climate_left ?? null,
    autoSeatClimateRight: cl?.auto_seat_climate_right ?? null,
    autoSteeringWheelHeat: cl?.auto_steering_wheel_heat ?? null,
    dashcamState: vs?.dashcam_state ?? null,
    scheduledChargingPending: c?.scheduled_charging_pending ?? null,
    tripCharging: c?.trip_charging ?? null,
    activeRoute,
  };
}

/** The tyres in a snapshot; four unknowns when it carries no reading. */
function tyreStatesOf(v: VehicleData | null) {
  const reading = v ? createTyreReading(v) : null;
  return tyreStates(reading ? tyreReadingOf(reading) : null);
}

/** Tesla reports door/window positions as numbers; anything above 0 is open. */
function openOrNull(n: number | null | undefined): boolean | null {
  return n == null ? null : n > 0;
}
