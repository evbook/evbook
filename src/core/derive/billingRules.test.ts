import { describe, expect, it } from "bun:test";
import type { TariffPriceDto } from "@shared/api-types";
import { billableMinutes, isFreeSession, meteredGridKwh } from "./billingRules";
import { priceCharge, type ChargeForPricing, type PlacePricing } from "./cost";

const MIN = 60_000;
const H = 60 * MIN;

describe("billableMinutes", () => {
  it("rounds to the nearest minute, a half rounding up (E23)", () => {
    expect(billableMinutes(0, 12 * MIN + 25_000)).toBe(12);
    expect(billableMinutes(0, 12 * MIN + 30_000)).toBe(13);
    expect(billableMinutes(0, 12 * MIN + 35_000)).toBe(13);
    expect(billableMinutes(0, 0)).toBe(0);
  });

  it("measures the span, not the clock", () => {
    const from = Date.UTC(2026, 6, 1, 18, 0, 17);
    expect(billableMinutes(from, from + 29_999)).toBe(0);
    expect(billableMinutes(from, from + 30_000)).toBe(1);
  });
});

describe("meteredGridKwh", () => {
  it("bills the larger of energy added and energy used (E24)", () => {
    expect(meteredGridKwh(30, 32)).toBe(32);
    expect(meteredGridKwh(33, 32)).toBe(33);
  });

  it("counts an unknown energy added as 0 (E24)", () => {
    expect(meteredGridKwh(null, 12)).toBe(12);
  });
});

describe("isFreeSession", () => {
  it("is free only with the setting on and a Tesla fast charger", () => {
    expect(isFreeSession(true, "Tesla")).toBe(true);
    expect(isFreeSession(true, "Tesla V3")).toBe(true);
    expect(isFreeSession(true, "Combo")).toBe(false);
    expect(isFreeSession(true, "<invalid>")).toBe(false);
    expect(isFreeSession(true, null)).toBe(false);
    expect(isFreeSession(false, "Tesla")).toBe(false);
  });
});

// The rules through the kept pricing code. A place in Berlin with a flat per-kWh
// tariff from 2026-01-01; a session from 20:00 local on 1 July 2026, 4 hours on
// AC at a steady 8 kW, 30 kWh added and 32 used.
describe("the billing rules in pricing", () => {
  const BERLIN = "Europe/Berlin";
  /** 20:00 local on 1 July 2026 (UTC+2). */
  const EVENING = Date.UTC(2026, 6, 1, 18);

  function place(prices: Partial<TariffPriceDto>[], extra: Partial<PlacePricing> = {}): PlacePricing {
    return {
      tariff: prices.map((p) => ({
        validFrom: "2026-01-01",
        billingType: "per_kwh",
        rate: 0.3,
        sessionFeeCents: null,
        windows: [],
        ...p,
      })),
      timeZone: BERLIN,
      chargerPowerKw: null,
      acEfficiency: null,
      dcEfficiency: null,
      ...extra,
    };
  }

  function steady(from: number, to: number, powerKw: number, every = MIN) {
    const samples = [];
    for (let at = from; at <= to; at += every) samples.push({ at, powerKw });
    return samples;
  }

  function charge(extra: Partial<ChargeForPricing> = {}): ChargeForPricing {
    const startAt = extra.startAt ?? EVENING;
    return {
      startAt,
      endAt: startAt + 4 * H,
      startAfter: null,
      startBefore: null,
      endAfter: null,
      endBefore: null,
      energyAdded: 30,
      energyUsed: 32,
      energyRange: null,
      reconstructed: false,
      dc: false,
      samples: steady(startAt, startAt + 4 * H, 8),
      fastChargerType: null,
      freeSupercharging: false,
      carAcLimitKw: 11.5,
      ...extra,
    };
  }

  it("prices a free Supercharging session at 0, with or without a place (E25)", () => {
    const free = charge({ freeSupercharging: true, fastChargerType: "Tesla", dc: true });
    for (const where of [null, place([{ rate: 0.55 }])]) {
      const cost = priceCharge(free, where);
      expect(cost?.min).toBe(0);
      expect(cost?.max).toBe(0);
      expect(cost?.detail.free).toBe(true);
    }
  });

  it("bills a session the setting or the charger type does not make free (E26)", () => {
    for (const c of [
      charge({ freeSupercharging: true, fastChargerType: "Combo" }),
      charge({ freeSupercharging: false, fastChargerType: "Tesla" }),
    ]) {
      const cost = priceCharge(c, place([{ rate: 0.3 }]));
      expect(cost?.min).toBeCloseTo(960, 6);
      expect(cost?.max).toBeCloseTo(960, 6);
      expect(cost?.detail.free).toBe(false);
    }
  });

  it("bills the larger metered figure plus the session fee, not as an estimate (E27)", () => {
    const cost = priceCharge(charge(), place([{ rate: 0.25, sessionFeeCents: 50 }]));
    expect(cost?.min).toBeCloseTo(850, 6);
    expect(cost?.detail.billedKwh).toEqual({ min: 32, max: 32 });
    expect(cost?.detail.estimated).toBe(false);
  });

  it("bills whole minutes per minute (E28)", () => {
    const c = charge({ endAt: EVENING + 45 * MIN, samples: steady(EVENING, EVENING + 45 * MIN, 8) });
    const cost = priceCharge(c, place([{ billingType: "per_minute", rate: 0.2 }]));
    expect(cost?.min).toBeCloseTo(900, 6);
    expect(cost?.max).toBeCloseTo(900, 6);
  });

  it("bills only the session fee at rate 0 (E29)", () => {
    const cost = priceCharge(charge(), place([{ rate: 0, sessionFeeCents: 180 }]));
    expect(cost?.min).toBeCloseTo(180, 6);
    expect(cost?.max).toBeCloseTo(180, 6);
  });

  it("leaves unpriced a session with no place, no tariff or no energy (E30)", () => {
    expect(priceCharge(charge(), null)).toBeNull();
    expect(priceCharge(charge(), place([]))).toBeNull();
    expect(priceCharge(charge({ energyAdded: null, energyUsed: null }), place([{ rate: 0.3 }]))).toBeNull();
  });

  it("prices by the tariff's first day in the place's own zone (E31)", () => {
    // 23:15 in Berlin on 31 December 2025 is 22:15 UTC.
    const startAt = Date.UTC(2025, 11, 31, 22, 15);
    expect(priceCharge(charge({ startAt }), place([{ rate: 0.3 }]))).toBeNull();
    // Kiritimati is UTC+14: already 1 January 2026 there.
    const kiritimati = priceCharge(charge({ startAt }), place([{ rate: 0.3 }], { timeZone: "Pacific/Kiritimati" }));
    expect(kiritimati).not.toBeNull();
  });

  it("uses the price in force on the session's day (E32)", () => {
    const tariff = place([
      { validFrom: "2026-01-01", rate: 0.3 },
      { validFrom: "2026-07-01", rate: 0.4 },
    ]);
    const july = priceCharge(charge({ energyAdded: 11, energyUsed: 12 }), tariff);
    expect(july?.min).toBeCloseTo(480, 6);
    const dayBefore = priceCharge(charge({ startAt: EVENING - 24 * H, energyAdded: 11, energyUsed: 12 }), tariff);
    expect(dayBefore?.min).toBeCloseTo(360, 6);
  });
});
