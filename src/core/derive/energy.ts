/**
 * Energy totals of a charging session, from its stored `charges` rows: the
 * energy that reached the battery (the car's own counter), the energy drawn
 * from the charger (integrated from each sample's power), and the fast charger
 * type the session reported. Every function sorts the rows by time itself, so
 * callers may pass them in any order.
 */

/** One `charges` row, as far as the session totals need it. */
export interface ChargeSample {
  date_at: number;
  charger_power: number | null;
  charger_voltage: number | null;
  charger_actual_current: number | null;
  charger_phases: number | null;
  charge_energy_added: number | null;
  fast_charger_type?: string | null;
}

/** Sessions with at most this many samples are too short to judge the phase count. */
const MIN_SAMPLES_FOR_PHASES = 15;
/** How close to √3 the implied phase count must be for a three-phase charger reporting line-to-neutral voltage. */
const SQRT3_TOLERANCE = 0.1;
/** How close to a whole number the implied phase count must be to trust it. */
const WHOLE_PHASE_TOLERANCE = 0.3;
const MS_PER_HOUR = 3_600_000;

function byTime(rows: readonly ChargeSample[]): ChargeSample[] {
  return [...rows].sort((a, b) => a.date_at - b.date_at);
}

/** Rounds to 0.01 kWh. */
function roundToHundredth(kwh: number): number {
  return Math.round(kwh * 100) / 100;
}

/**
 * Energy that reached the battery over the session, kWh, or null when unknown.
 * The last counter value minus the first; a last value of exactly 0 is a counter
 * reset, and the largest value seen stands in for it. Unknown when the counter
 * never left 0 or went backwards.
 */
export function calculateEnergyAdded(rows: ChargeSample[]): number | null {
  const values = byTime(rows)
    .map((r) => r.charge_energy_added)
    .filter((v): v is number => v != null);
  if (values.length === 0) return null;
  const first = values[0]!;
  let end = values[values.length - 1]!;
  if (end === 0) end = values.reduce((a, b) => (b > a ? b : a));
  if (end === 0) return null;
  const added = end - first;
  if (added < 0) return null;
  return roundToHundredth(added);
}

/**
 * The phase count to multiply current × voltage by for this session, or null
 * when it cannot be determined (then each sample's reported power is used).
 *
 * The implied count p is the mean of power ÷ (current × voltage); the charger's
 * own count is trusted only when p agrees with it. A charger reporting 3 phases
 * with p near √3 measures line-to-neutral voltage, so √3 is the factor. A count
 * the charger reports is never used on its own: a US 240 V split-phase charger
 * says 2 and would double its energy.
 */
export function effectivePhases(rows: readonly ChargeSample[]): number | null {
  if (rows.length <= MIN_SAMPLES_FOR_PHASES) return null;
  let ratioSum = 0;
  let ratioCount = 0;
  let phaseSum = 0;
  let phaseCount = 0;
  for (const r of rows) {
    const { charger_power: power, charger_actual_current: current, charger_voltage: voltage } = r;
    if (power != null && current != null && voltage != null && current * voltage !== 0) {
      ratioSum += (power * 1000) / (current * voltage);
      ratioCount++;
    }
    if (r.charger_phases != null) {
      phaseSum += r.charger_phases;
      phaseCount++;
    }
  }
  if (ratioCount === 0 || phaseCount === 0) return null;
  const p = ratioSum / ratioCount;
  if (!(p > 0)) return null;
  const reported = Math.round(phaseSum / phaseCount);
  const nearest = Math.round(p);
  // A count below 1 is no phase count (amendment A6): the reported power is used.
  if (nearest < 1) return null;
  if (reported === nearest) return reported;
  if (reported === 3 && Math.abs(p / Math.sqrt(3) - 1) <= SQRT3_TOLERANCE) return Math.sqrt(3);
  if (Math.abs(p - nearest) <= WHOLE_PHASE_TOLERANCE) return nearest;
  return null;
}

/** A sample's power, kW: computed from current, voltage and the session's phase count when it can be, else as reported. */
function samplePowerKw(r: ChargeSample, phases: number | null): number | null {
  if (phases != null && r.charger_phases != null && r.charger_actual_current != null && r.charger_voltage != null) {
    return (r.charger_actual_current * r.charger_voltage * phases) / 1000;
  }
  return r.charger_power;
}

/**
 * Energy drawn from the charger over the session, kWh, or null when unknown.
 * Each pair of consecutive samples adds the later sample's power × the time
 * between them. A pair with no power, or a negative energy, is left out and does
 * not count as measured; with no measured pair (0 or 1 samples, no power at all)
 * the result is unknown, which is not the same as 0 kWh.
 */
export function calculateEnergyUsed(rows: ChargeSample[]): number | null {
  const sorted = byTime(rows);
  const phases = effectivePhases(sorted);
  let total = 0;
  let measured = false;
  for (let i = 1; i < sorted.length; i++) {
    const later = sorted[i]!;
    const power = samplePowerKw(later, phases);
    if (power == null) continue;
    const kwh = (power * (later.date_at - sorted[i - 1]!.date_at)) / MS_PER_HOUR;
    if (kwh < 0) continue;
    total += kwh;
    measured = true;
  }
  return measured ? roundToHundredth(total) : null;
}

/**
 * The fast charger type the session reported: the most frequent non-empty
 * `fast_charger_type` among samples drawing power (`<invalid>` counts like any
 * other), or null when none qualifies. Of two equally frequent types, the one
 * the session reported first wins.
 */
export function modalFastChargerType(rows: ChargeSample[]): string | null {
  const samplesPerChargerType = new Map<string, number>();
  for (const r of byTime(rows)) {
    const type = r.fast_charger_type;
    if (r.charger_power == null || !(r.charger_power > 0) || type == null || type === "") continue;
    samplesPerChargerType.set(type, (samplesPerChargerType.get(type) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [type, count] of samplesPerChargerType) {
    if (count > bestCount) {
      best = type;
      bestCount = count;
    }
  }
  return best;
}
