import type { PreferredRange, VampireDrainDto } from "@shared/api-types";
import type { SqlDatabase } from "../../../platform/ports";

/** Range lost while the car stood idle, per idle stretch at least `minHours` long. */
export async function vampireDrain(
  _db: SqlDatabase,
  _opts: { carId: number; minHours: number; preferredRange: PreferredRange },
): Promise<VampireDrainDto> {
  throw new Error("clean-room: not implemented");
}
