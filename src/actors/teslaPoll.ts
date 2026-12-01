import type { AppEnv } from "../platform/env";
import type { ActorStorage } from "../platform/ports";
import type { CarSummaryDto } from "@shared/api-types";
import type { CarCommand, CommandResult, MachineState, PassResult, PolledCar, ProviderPoller } from "./providerPoll";

/** Reads a Tesla through the Owner API (see `ProviderPoller`). */
export class TeslaPoller implements ProviderPoller {
  constructor(
    private readonly storage: ActorStorage,
    private readonly env: AppEnv,
  ) {}

  get minDelayMs(): number {
    throw new Error("clean-room: not implemented");
  }

  pass(_car: PolledCar, _state: MachineState): Promise<PassResult> {
    throw new Error("clean-room: not implemented");
  }

  restart(): Promise<void> {
    throw new Error("clean-room: not implemented");
  }

  summarize(_summary: CarSummaryDto): Promise<void> {
    throw new Error("clean-room: not implemented");
  }

  send(_car: PolledCar, _command: CarCommand): Promise<CommandResult> {
    throw new Error("clean-room: not implemented");
  }
}
