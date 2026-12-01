import { BLOCKER_MESSAGES, canFallAsleep, stateLabel, type CarSettingsLike, type FsmData } from "../core/fsm";
import { milesToKm, mphToKmh } from "../core/convert";
import type { CarSummaryDto } from "@shared/api-types";
import { summaryExtras } from "./summaryExtras";

/**
 * A car's summary, the card and the MQTT values, from the last payload its
 * actor holds — Tesla's shape, which every provider's reading is mapped into.
 * The poller adds what it knows besides (`ProviderPoller.summarize`).
 */
export function buildSummary(carId: number, data: FsmData, settings: CarSettingsLike): CarSummaryDto {
  const v = data.lastResponse;
  const c = v?.charge_state;
  const cl = v?.climate_state;
  const vs = v?.vehicle_state;
  const d = v?.drive_state;
  const su = vs?.software_update;

  const doorsOpen = [vs?.df, vs?.pf, vs?.dr, vs?.pr].some((n) => typeof n === "number" && n > 0);
  const trunkOpen = [vs?.ft, vs?.rt].some((n) => typeof n === "number" && n > 0);
  const windowsOpen = [vs?.fd_window, vs?.fp_window, vs?.rd_window, vs?.rp_window].some(
    (n) => typeof n === "number" && n > 0,
  );

  const blocker = v && data.state.name === "online" ? canFallAsleep(v, settings) : null;

  const {
    driverTempSetting,
    chargerVoltage,
    chargerCurrent,
    chargerPhases,
    tpmsSoftWarningFl,
    tpmsSoftWarningFr,
    tpmsSoftWarningRl,
    tpmsSoftWarningRr,
    ...extras
  } = summaryExtras(v);

  return {
    carId,
    provider: "tesla",
    state: stateLabel(data.state),
    since: data.lastStateChangeAt || null,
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
    driverTempSetting,
    isClimateOn: cl?.is_climate_on ?? null,
    isPreconditioning: cl?.is_preconditioning ?? null,
    locked: vs?.locked ?? null,
    sentryMode: vs?.sentry_mode ?? null,
    isUserPresent: vs?.is_user_present ?? null,
    doorsOpen,
    trunkOpen,
    windowsOpen,
    chargingState: c?.charging_state ?? null,
    chargerPower: c?.charger_power ?? null,
    chargerVoltage,
    chargerCurrent,
    chargerPhases,
    chargeEnergyAdded: c?.charge_energy_added ?? null,
    timeToFullCharge: c?.time_to_full_charge ?? null,
    chargePortDoorOpen: c?.charge_port_door_open ?? null,
    version: vs?.car_version ?? null,
    updateAvailable: su?.status === "available",
    updateVersion: su?.version ?? null,
    tpmsPressureFl: vs?.tpms_pressure_fl ?? null,
    tpmsPressureFr: vs?.tpms_pressure_fr ?? null,
    tpmsPressureRl: vs?.tpms_pressure_rl ?? null,
    tpmsPressureRr: vs?.tpms_pressure_rr ?? null,
    tpmsSoftWarningFl,
    tpmsSoftWarningFr,
    tpmsSoftWarningRl,
    tpmsSoftWarningRr,
    ...extras,
    sleepBlocker: blocker ? BLOCKER_MESSAGES[blocker] : null,
    lastFetchAt: null,
    lastError: null,
  };
}
