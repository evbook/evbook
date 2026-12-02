import { describe, expect, it } from "bun:test";
import { pluggedInTitle } from "./chargePort";

/** The plugged-in chip (clean-room-specs/M5 R98, amendment A5). */
describe("pluggedInTitle", () => {
  it("E86: port door open and no charging state: the chip shows, saying the car is plugged in", () => {
    expect(pluggedInTitle({ chargePortDoorOpen: true, chargingState: null })).toBe("Plugged in");
  });

  it("E87: port door state unknown: no chip", () => {
    expect(pluggedInTitle({ chargePortDoorOpen: null, chargingState: "Charging" })).toBeNull();
  });

  it("an open door with a known state names it; Disconnected or a closed door shows nothing", () => {
    expect(pluggedInTitle({ chargePortDoorOpen: true, chargingState: "Stopped" })).toContain("Stopped");
    expect(pluggedInTitle({ chargePortDoorOpen: true, chargingState: "Disconnected" })).toBeNull();
    expect(pluggedInTitle({ chargePortDoorOpen: false, chargingState: "Charging" })).toBeNull();
  });
});
