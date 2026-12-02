import { describe, expect, it } from "bun:test";
import {
  calculateEnergyAdded,
  calculateEnergyUsed,
  effectivePhases,
  modalFastChargerType,
  type ChargeSample,
} from "./energy";

const T0 = Date.UTC(2026, 6, 1, 18);
const STEP = 30_000;

function sample(i: number, extra: Partial<ChargeSample> = {}): ChargeSample {
  return {
    date_at: T0 + i * STEP,
    charger_power: null,
    charger_voltage: null,
    charger_actual_current: null,
    charger_phases: null,
    charge_energy_added: null,
    ...extra,
  };
}

/** 7.5 kW reported, 230 V × 10 A × 3 phases (6.9 kW computed), counter 0.06 × index. */
function standard(count: number): ChargeSample[] {
  return Array.from({ length: count }, (_, i) =>
    sample(i, {
      charger_power: 7.5,
      charger_voltage: 230,
      charger_actual_current: 10,
      charger_phases: 3,
      charge_energy_added: 0.06 * i,
    }),
  );
}

function uniform(count: number, extra: Partial<ChargeSample>): ChargeSample[] {
  return Array.from({ length: count }, (_, i) => sample(i, extra));
}

function counters(values: (number | null)[]): ChargeSample[] {
  return values.map((v, i) => sample(i, { charge_energy_added: v }));
}

describe("calculateEnergyAdded", () => {
  it("is the last counter minus the first (E1)", () => {
    expect(calculateEnergyAdded(standard(12))).toBe(0.66);
  });

  it("uses the largest value seen when the counter reset to 0 at the end (E2)", () => {
    expect(calculateEnergyAdded(counters([1.0, 1.5, 2.0, 2.5, 0]))).toBe(1.5);
  });

  it("is unknown when the counter went backwards (E3)", () => {
    expect(calculateEnergyAdded(counters([8, 6, 3]))).toBeNull();
  });

  it("is unknown with no samples (E4)", () => {
    expect(calculateEnergyAdded([])).toBeNull();
  });

  it("is unknown, not 0, when the counter never left 0 (E5)", () => {
    expect(calculateEnergyAdded(counters([0, 0, 0, 0, 0, 0]))).toBeNull();
  });

  it("ignores missing counter values (E6)", () => {
    expect(calculateEnergyAdded(counters([null, 1.5, null, 4.25]))).toBe(2.75);
  });

  it("is unknown when no sample has a counter", () => {
    expect(calculateEnergyAdded(counters([null, null]))).toBeNull();
  });

  it("reads the counter in time order whatever order the rows come in (E20)", () => {
    expect(calculateEnergyAdded(standard(21).reverse())).toBe(1.2);
  });
});

describe("effectivePhases", () => {
  it("is undetermined at 15 samples and 3 at 16 standard ones (E7)", () => {
    expect(effectivePhases(standard(15))).toBeNull();
    expect(effectivePhases(standard(16))).toBe(3);
  });

  it("is √3 for a three-phase charger reporting line-to-neutral voltage (E8)", () => {
    const rows = uniform(18, {
      charger_voltage: 230,
      charger_actual_current: 10,
      charger_phases: 3,
      charger_power: 4.0,
    });
    expect(effectivePhases(rows)).toBeCloseTo(Math.sqrt(3), 12);
  });

  it("is the whole number p is near when the charger's count disagrees (E9)", () => {
    const rows = uniform(18, {
      charger_voltage: 230,
      charger_actual_current: 10,
      charger_phases: 1,
      charger_power: 4.5,
    });
    expect(effectivePhases(rows)).toBe(2);
  });

  it("is undetermined when p is far from any whole number (E10)", () => {
    const rows = uniform(18, {
      charger_voltage: 120,
      charger_actual_current: 20,
      charger_phases: 1,
      charger_power: 6.0,
    });
    expect(effectivePhases(rows)).toBeNull();
  });

  it("is undetermined when no sample reports phases, or none has current and voltage", () => {
    expect(
      effectivePhases(uniform(18, { charger_voltage: 230, charger_actual_current: 10, charger_power: 6.9 })),
    ).toBeNull();
    expect(effectivePhases(uniform(18, { charger_phases: 3, charger_power: 6.9 }))).toBeNull();
    expect(
      effectivePhases(
        uniform(18, { charger_voltage: 230, charger_actual_current: 0, charger_phases: 3, charger_power: 6.9 }),
      ),
    ).toBeNull();
  });

  it("is undetermined when p is not above 0, or rounds to 0", () => {
    expect(
      effectivePhases(
        uniform(18, { charger_voltage: 230, charger_actual_current: 10, charger_phases: 1, charger_power: 0 }),
      ),
    ).toBeNull();
    // p ≈ 0.22: within 0.3 of 0, but 0 phases is no phase count.
    expect(
      effectivePhases(
        uniform(18, { charger_voltage: 230, charger_actual_current: 10, charger_phases: 3, charger_power: 0.5 }),
      ),
    ).toBeNull();
  });
});

describe("effective phase count at least 1 (amendment A6)", () => {
  it("a charger reporting 0 phases with an implied count that rounds to 0: undetermined, so the reported power is used", () => {
    // 0.3 kW reported over 230 V × 10 A: p ≈ 0.13.
    const rows = uniform(18, {
      charger_voltage: 230,
      charger_actual_current: 10,
      charger_phases: 0,
      charger_power: 0.3,
    });
    expect(effectivePhases(rows)).toBeNull();
    // 17 intervals of reported 0.3 kW, not 0 kW.
    expect(calculateEnergyUsed(rows.map((r, i) => ({ ...r, date_at: T0 + i * 3_600_000 })))).toBeGreaterThan(0);
  });
});

describe("calculateEnergyUsed", () => {
  it("multiplies in √3 for a line-to-neutral three-phase charger (E8)", () => {
    const rows = uniform(18, {
      charger_voltage: 230,
      charger_actual_current: 10,
      charger_phases: 3,
      charger_power: 4.0,
    });
    expect(calculateEnergyUsed(rows)).toBe(0.56);
  });

  it("uses the implied phase count over the reported one (E9)", () => {
    const rows = uniform(18, {
      charger_voltage: 230,
      charger_actual_current: 10,
      charger_phases: 1,
      charger_power: 4.5,
    });
    expect(calculateEnergyUsed(rows)).toBe(0.65);
  });

  it("falls back to the reported power when phases are undetermined (E10)", () => {
    const rows = uniform(18, {
      charger_voltage: 120,
      charger_actual_current: 20,
      charger_phases: 1,
      charger_power: 6.0,
    });
    expect(calculateEnergyUsed(rows)).toBe(0.85);
  });

  it("uses a determined count of 4 (E11)", () => {
    const rows = uniform(18, {
      charger_voltage: 120,
      charger_actual_current: 20,
      charger_phases: 1,
      charger_power: 9.6,
    });
    expect(calculateEnergyUsed(rows)).toBe(1.36);
  });

  it("integrates current × voltage × phases, not the reported power (E12)", () => {
    expect(calculateEnergyUsed(standard(21))).toBe(1.15);
  });

  it("integrates the reported power when no phases are reported (E13)", () => {
    expect(calculateEnergyUsed(uniform(5, { charger_power: 40 }))).toBe(1.33);
  });

  it("never multiplies in the charger's own phase count on a short session (E14)", () => {
    const rows = uniform(5, {
      charger_voltage: 240,
      charger_actual_current: 40,
      charger_phases: 2,
      charger_power: 9.6,
    });
    expect(calculateEnergyUsed(rows)).toBe(0.32);
  });

  it("uses the reported power for a sample missing current or voltage (E15)", () => {
    const rows = standard(21);
    rows[7] = { ...rows[7]!, charger_actual_current: null };
    rows[8] = { ...rows[8]!, charger_voltage: null };
    expect(calculateEnergyUsed(rows)).toBe(1.16);
  });

  it("drops a pair whose energy is negative (E16)", () => {
    const rows = uniform(5, { charger_power: 40 });
    rows[2] = { ...rows[2]!, charger_power: -40 };
    expect(calculateEnergyUsed(rows)).toBe(1.0);
  });

  it("is unknown for a single sample, or none (E17)", () => {
    expect(calculateEnergyUsed(uniform(1, { charger_power: 40 }))).toBeNull();
    expect(calculateEnergyUsed([])).toBeNull();
  });

  it("is unknown when no sample reports power (E18)", () => {
    expect(calculateEnergyUsed(uniform(5, {}))).toBeNull();
  });

  it("is 0, not unknown, at a measured 0 kW (E19)", () => {
    expect(calculateEnergyUsed(uniform(5, { charger_power: 0 }))).toBe(0);
  });

  it("gives the same answer for rows in reverse order (E20)", () => {
    expect(calculateEnergyUsed(standard(21).reverse())).toBe(1.15);
  });

  it("charges each pair at the later sample's power", () => {
    const rows = [
      sample(0, { charger_power: 100 }),
      sample(1, { charger_power: 10 }),
      sample(2, { charger_power: 20 }),
    ];
    // (10 + 20) kW × 30 s.
    expect(calculateEnergyUsed(rows)).toBe(0.25);
  });
});

describe("modalFastChargerType", () => {
  const typed = (type: string, power: number, count: number, offset = 0) =>
    Array.from({ length: count }, (_, i) => sample(offset + i, { charger_power: power, fast_charger_type: type }));

  it("is the most frequent type among samples drawing power (E21)", () => {
    expect(modalFastChargerType([...typed("Combo", 50, 4), ...typed("Tesla", 120, 6, 4)])).toBe("Tesla");
  });

  it("counts Tesla's <invalid> placeholder like any other type (E21)", () => {
    expect(modalFastChargerType([...typed("Tesla", 120, 3), ...typed("<invalid>", 120, 5, 3)])).toBe("<invalid>");
  });

  it("is unknown when no sample draws power (E22)", () => {
    expect(modalFastChargerType(typed("Combo", 0, 4))).toBeNull();
  });

  it("ignores empty and missing types, and samples with no power", () => {
    expect(
      modalFastChargerType([
        sample(0, { charger_power: 50, fast_charger_type: "" }),
        sample(1, { charger_power: 50, fast_charger_type: null }),
        sample(2, { charger_power: null, fast_charger_type: "Combo" }),
      ]),
    ).toBeNull();
  });

  it("breaks a tie by the type reported first in time", () => {
    const rows = [...typed("Combo", 50, 2, 2), ...typed("Tesla", 50, 2, 0)];
    expect(modalFastChargerType(rows)).toBe("Tesla");
  });
});
