import type { CarSummaryDto } from "@shared/api-types";

/**
 * The plugged-in chip's tooltip, or null when there is no chip
 * (clean-room-specs/M5 R98 as amended, A5): the charge port door is reported
 * open and the charging state is anything but `Disconnected`, an unknown one
 * included. An unknown door state shows nothing.
 */
export function pluggedInTitle(summary: Pick<CarSummaryDto, "chargePortDoorOpen" | "chargingState">): string | null {
  if (summary.chargePortDoorOpen !== true || summary.chargingState === "Disconnected") return null;
  return summary.chargingState ? `Charge cable connected — ${summary.chargingState}` : "Plugged in";
}
