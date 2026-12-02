import type { CarSummaryDto } from "@shared/api-types";
import { milesToKm, mphToKmh } from "../core/convert";
import { labelOf } from "../core/machine/state";
import { anyOpen, sleepBlocker, type SleepSettings } from "../core/machine/rules";
import type { VehicleData } from "../core/tesla/wire";
import type { MachineState } from "./providerPoll";
import { summaryExtras } from "./summaryExtras";

/**
 * A car's summary, for the card and the MQTT values, from what its actor
 * holds (clean-room-specs/M9). The fields every reading fills the same way are
 * in `summaryExtras`; the poller adds what it knows besides
 * (`ProviderPoller.summarize`). No I/O: the same inputs give the same output.
 *
 * `state` is null for a car with no state stored yet: label `unknown`, no
 * `since`, and every reading empty. `settings` is the car's `car_settings`
 * row, for the sleep-blocker check.
 */
export function buildSummary(carId: number, state: MachineState | null, settings: SleepSettings): CarSummaryDto {
  const v: VehicleData | null = state?.last ?? null;
  const label = labelOf(state);
  const c = v?.charge_state;
  const d = v?.drive_state;
  const cl = v?.climate_state;
  const vs = v?.vehicle_state;

  // R5: only for an online car with a reading.
  const blocker = label === "online" && v ? sleepBlocker(v, settings) : null;

  return {
    carId,
    state: label,
    since: state?.since ? state.since : null,
    // The summary RPC's to fill (R4).
    healthy: true,

    batteryLevel: c?.battery_level ?? null,
    usableBatteryLevel: c?.usable_battery_level ?? null,
    chargeLimitSoc: c?.charge_limit_soc ?? null,
    idealBatteryRangeKm: milesToKm(c?.ideal_battery_range, 2),
    ratedBatteryRangeKm: milesToKm(c?.battery_range, 2),
    estBatteryRangeKm: milesToKm(c?.est_battery_range, 2),

    odometerKm: milesToKm(vs?.odometer, 1),
    speedKmh: mphToKmh(d?.speed),
    power: d?.power ?? null,
    shiftState: d?.shift_state ?? null,
    latitude: d?.latitude ?? null,
    longitude: d?.longitude ?? null,
    heading: d?.heading ?? null,

    insideTemp: cl?.inside_temp ?? null,
    outsideTemp: cl?.outside_temp ?? null,
    isClimateOn: cl?.is_climate_on ?? null,
    isPreconditioning: cl?.is_preconditioning ?? null,

    locked: vs?.locked ?? null,
    sentryMode: vs?.sentry_mode ?? null,
    isUserPresent: vs?.is_user_present ?? null,
    doorsOpen: anyOpen(vs?.df, vs?.pf, vs?.dr, vs?.pr),
    trunkOpen: anyOpen(vs?.ft, vs?.rt),
    windowsOpen: anyOpen(vs?.fd_window, vs?.fp_window, vs?.rd_window, vs?.rp_window),

    chargingState: c?.charging_state ?? null,
    chargerPower: c?.charger_power ?? null,
    chargeEnergyAdded: c?.charge_energy_added ?? null,
    timeToFullCharge: c?.time_to_full_charge ?? null,
    chargePortDoorOpen: c?.charge_port_door_open ?? null,

    version: vs?.car_version ?? null,
    updateAvailable: vs?.software_update?.status === "available",
    updateVersion: vs?.software_update?.version || null,

    tpmsPressureFl: vs?.tpms_pressure_fl ?? null,
    tpmsPressureFr: vs?.tpms_pressure_fr ?? null,
    tpmsPressureRl: vs?.tpms_pressure_rl ?? null,
    tpmsPressureRr: vs?.tpms_pressure_rr ?? null,

    sleepBlocker: blocker?.message ?? null,
    lastFetchAt: null,
    lastError: null,
    // The RPC fills in the car's own; a summary built without it names none (review L8).
    provider: "unknown",

    ...summaryExtras(v),
  };
}
