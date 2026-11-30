import { BLOCKER_MESSAGES, canFallAsleep, stateLabel, type CarSettingsLike, type FsmData } from "../core/fsm";
import { createTyreReading, snapshotDate, tyreReadingOf, type VehicleData } from "../core/tesla/payload";
import { milesToKm, mphToKmh } from "../core/convert";
import type { CarSummaryDto } from "@shared/api-types";
import { tyreStates } from "@shared/tyres";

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
    driverTempSetting: cl?.driver_temp_setting ?? null,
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
    chargerVoltage: c?.charger_voltage ?? null,
    chargerCurrent: c?.charger_actual_current ?? null,
    chargerPhases: c?.charger_phases ?? null,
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
    sleepBlocker: blocker ? BLOCKER_MESSAGES[blocker] : null,
    lastFetchAt: null,
    lastError: null,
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
