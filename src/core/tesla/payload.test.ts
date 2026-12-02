import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { charging, driving, parked, vehicleData } from "../../../test/fixtures";
import { toVehicleData } from "../volvo/vehicleData";
import { createCharge, createPosition, identify, modelFromCarType, snapshotDate } from "./payload";
import type { VehicleData } from "./wire";

const T = 1_700_000_000_000;
const KM_PER_MI = 1 / 0.62137119223733;
const r = <V>(v: V) => ({ v, at: T });

/** The `positions` columns the mapping table names (R5): the same set as the column list in `src/db/repo.ts`. */
const POSITION_COLUMNS = [
  "date_at",
  "latitude",
  "longitude",
  "speed",
  "power",
  "odometer",
  "elevation",
  "ideal_battery_range_km",
  "rated_battery_range_km",
  "est_battery_range_km",
  "battery_level",
  "usable_battery_level",
  "outside_temp",
  "inside_temp",
  "fan_status",
  "driver_temp_setting",
  "passenger_temp_setting",
  "is_climate_on",
  "is_rear_defroster_on",
  "is_front_defroster_on",
  "battery_heater",
  "battery_heater_on",
  "battery_heater_no_power",
  "tpms_pressure_fl",
  "tpms_pressure_fr",
  "tpms_pressure_rl",
  "tpms_pressure_rr",
];

afterEach(() => {
  setSystemTime();
});

describe("createPosition", () => {
  it("maps the driving fixture, converting miles and mph (E1)", () => {
    const p = createPosition(driving());
    expect(p.date_at).toBe(T);
    expect(p.speed).toBe(48);
    expect(p.power).toBe(20);
    expect(p.odometer).toBe(16093.44);
    expect(p.rated_battery_range_km).toBe(289.68);
    expect(p.ideal_battery_range_km).toBe(321.87);
    expect(p.est_battery_range_km).toBe(273.59);
    expect(p.battery_level).toBe(70);
    expect(p.elevation).toBeNull();
    expect(p.outside_temp).toBe(12.5);
    expect(p.tpms_pressure_fl).toBe(2.9);
  });

  it("rounds speed to a whole km/h (E2)", () => {
    expect(createPosition(driving({ speed: 60 })).speed).toBe(97);
    expect(createPosition(driving({ speed: 1 })).speed).toBe(2);
    expect(createPosition(driving({ speed: 0.3 })).speed).toBe(0);
  });

  it("keeps a missing speed missing and a 0 power 0 (E3)", () => {
    const p = createPosition(parked());
    expect(p.speed).toBeNull();
    expect(p.power).toBe(0);
  });

  it("keeps the odometer to 6 decimals (E4)", () => {
    expect(createPosition(driving({ odometer: 10_000.18 })).odometer).toBe(16093.729682);
  });

  it("lands back on another make's own kilometres (E5)", () => {
    const v = vehicleData({ odometer: 25_408 * 0.62137119223733, ratedRange: 228 * 0.62137119223733 });
    const p = createPosition(v);
    expect(p.odometer).toBe(25_408);
    expect(p.rated_battery_range_km).toBe(228);
  });

  it("is timed by the drive state, not the charge state (E8)", () => {
    const v = driving();
    v.charge_state!.timestamp = T + 5_000;
    expect(createPosition(v).date_at).toBe(T);
  });

  it("builds from the barest snapshot, every column null but the time (E10)", () => {
    setSystemTime(new Date(T + 42));
    const p = createPosition(bare());
    expect(p.date_at).toBe(T + 42);
    for (const [key, value] of Object.entries(p)) if (key !== "date_at") expect(value).toBeNull();
  });

  it("copies what a Volvo does not report as missing (E14)", () => {
    const v = toVehicleData(
      { position: r({ lat: 52.52, lon: 13.405 }), soc: r(60) },
      { vin: "V", at: T, sessionEnergyKwh: null },
    );
    const p = createPosition(v);
    expect(p.speed).toBeNull();
    expect(p.power).toBeNull();
    expect(p.outside_temp).toBeNull();
    expect(p.latitude).toBe(52.52);
  });

  it("copies a tyre pressure of 0 (E16)", () => {
    expect(createPosition(parked({ tpms: { tpms_pressure_rl: 0 } })).tpms_pressure_rl).toBe(0);
  });

  it("has exactly the positions columns, no more (R5)", () => {
    const keys = Object.keys(createPosition(driving())).sort();
    expect(keys).toEqual([...POSITION_COLUMNS].sort());
  });

  it("copies values unconverted where the unit is already EVBook's", () => {
    const v = driving({ power: -12.3 });
    v.climate_state!.inside_temp = 21.37;
    const p = createPosition(v);
    expect(p.power).toBe(-12.3);
    expect(p.inside_temp).toBe(21.37);
  });

  it("converts with the shared factor", () => {
    expect(createPosition(driving({ ratedRange: 100 })).rated_battery_range_km).toBe(
      Math.round(100 * KM_PER_MI * 100) / 100,
    );
  });
});

describe("createCharge", () => {
  it("maps the charging fixture, a reported 0 kWh staying 0 (E6)", () => {
    const c = createCharge(charging());
    expect(c.charger_power).toBe(11);
    expect(c.charger_voltage).toBe(230);
    expect(c.charger_actual_current).toBe(16);
    expect(c.charger_phases).toBe(3);
    expect(c.charge_energy_added).toBe(0);
    expect(c.conn_charge_cable).toBe("IEC");
    expect(c.fast_charger_type).toBe("<invalid>");
    expect(c.date_at).toBe(T);
  });

  it("leaves unreported energy, power and ideal range null (E7)", () => {
    const v = charging();
    delete v.charge_state!.charge_energy_added;
    delete v.charge_state!.charger_power;
    delete v.charge_state!.ideal_battery_range;
    const c = createCharge(v);
    expect(c.charge_energy_added).toBeNull();
    expect(c.charger_power).toBeNull();
    expect(c.ideal_battery_range_km).toBeNull();
  });

  it("is timed by the charge state's own timestamp (E8)", () => {
    const v = charging();
    v.charge_state!.timestamp = T + 5_000;
    expect(createCharge(v).date_at).toBe(T + 5_000);
  });

  it("falls back to the snapshot time without a charge timestamp", () => {
    const v = charging();
    v.charge_state!.timestamp = null;
    expect(createCharge(v).date_at).toBe(T);
  });

  it("builds from the barest snapshot, every column null but the time (E10)", () => {
    setSystemTime(new Date(T + 42));
    const c = createCharge(bare());
    expect(c.date_at).toBe(T + 42);
    for (const [key, value] of Object.entries(c)) if (key !== "date_at") expect(value).toBeNull();
  });

  it("reads the pack temperatures from EVBook's own block (E11)", () => {
    const v = charging();
    v.pack_state = { temp_min: 8.5, temp_max: 11 };
    const c = createCharge(v);
    expect(c.battery_temp_min).toBe(8.5);
    expect(c.battery_temp_max).toBe(11);
    const none = createCharge(charging());
    expect(none.battery_temp_min).toBeNull();
    expect(none.battery_temp_max).toBeNull();
  });

  it("maps a Volvo DC charge (E15)", () => {
    const v = toVehicleData(
      {
        charging: r("charging" as const),
        cable: r("connected" as const),
        chargeType: r("DC" as const),
        powerKw: r(120),
      },
      { vin: "V", at: T, sessionEnergyKwh: 12.5 },
    );
    const c = createCharge(v);
    expect(c.charger_power).toBe(120);
    expect(c.charge_energy_added).toBe(12.5);
    expect(c.fast_charger_present).toBe(true);
    expect(c.charger_phases).toBeNull();
  });

  it("has every charges column the mapping table names", () => {
    expect(Object.keys(createCharge(charging())).sort()).toEqual(
      [
        "date_at",
        "battery_heater",
        "battery_heater_on",
        "battery_heater_no_power",
        "battery_level",
        "usable_battery_level",
        "charge_energy_added",
        "charger_actual_current",
        "charger_phases",
        "charger_pilot_current",
        "charger_power",
        "charger_voltage",
        "conn_charge_cable",
        "fast_charger_present",
        "fast_charger_brand",
        "fast_charger_type",
        "ideal_battery_range_km",
        "rated_battery_range_km",
        "not_enough_power_to_heat",
        "outside_temp",
        "battery_temp_min",
        "battery_temp_max",
      ].sort(),
    );
  });
});

describe("snapshotDate", () => {
  it("falls back to the vehicle state without a drive state (E9)", () => {
    const v = parked();
    delete v.drive_state;
    v.vehicle_state!.timestamp = T + 7;
    expect(snapshotDate(v)).toBe(T + 7);
  });

  it("is now when the reading carries no timestamp (E9)", () => {
    setSystemTime(new Date(T + 99));
    expect(snapshotDate(bare())).toBe(T + 99);
  });

  it("prefers the drive state's time (E8)", () => {
    const v = driving();
    v.vehicle_state!.timestamp = T - 1;
    expect(snapshotDate(v)).toBe(T);
  });
});

describe("identify", () => {
  it("maps car_type to the model letter, case-insensitively (E12)", () => {
    expect(modelFromCarType("model3")).toBe("3");
    expect(modelFromCarType("Models2")).toBe("S");
    expect(modelFromCarType("models")).toBe("S");
    expect(modelFromCarType("modelx")).toBe("X");
    expect(modelFromCarType("modely")).toBe("Y");
    expect(modelFromCarType("cybertruck")).toBeNull();
    expect(modelFromCarType("")).toBeNull();
    expect(modelFromCarType(null)).toBeNull();
    expect(modelFromCarType("constructor")).toBeNull();
  });

  it("reads the fixture's identity (E13)", () => {
    expect(identify(parked())).toEqual({
      model: "3",
      trim_badging: "74d",
      exterior_color: "MidnightSilver",
      wheel_type: "Pinwheel18",
      spoiler_type: "None",
      name: "Bro",
    });
  });

  it("is all unknown for the barest snapshot (E10)", () => {
    expect(identify(bare())).toEqual({
      model: null,
      trim_badging: null,
      exterior_color: null,
      wheel_type: null,
      spoiler_type: null,
      name: null,
    });
  });
});

function bare(): VehicleData {
  return { id: 1, vehicle_id: 2, vin: "VIN1", display_name: null, state: "online" };
}
