import type { CarSummaryDto } from "@shared/api-types";
import type { MachineState } from "./providerPoll";

/**
 * A car's summary, for the card and the MQTT values, from what its actor
 * holds. The fields every reading fills the same way are in `summaryExtras`;
 * the poller adds what it knows besides (`ProviderPoller.summarize`).
 */
export function buildSummary(_carId: number, _state: MachineState, _settings: unknown): CarSummaryDto {
  throw new Error("clean-room: not implemented");
}
