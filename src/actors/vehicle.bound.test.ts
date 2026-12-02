import { afterAll, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { FakeTesla, GLOBAL_HOST } from "../../test/fake-tesla";
import { parked } from "../../test/fixtures";
import { localDb } from "../../test/local-db";
import { memoryStorage } from "../../test/memory-storage";
import type { StepFunction } from "../core/machine/executor";
import type { AppEnv } from "../platform/env";
import { VehicleActor } from "./vehicle";

/**
 * clean-room-specs/M6 E4: a state machine contrived never to settle. The
 * runtime stops at the executor's step bound, writes the whole position
 * buffer, and schedules one next poll 15 s away. No real reading gets here
 * (M5 R69); the actor's step is replaced in a subclass.
 */

let steps = 0;

/** The actor with a step that never settles. */
class RestlessVehicle extends VehicleActor {
  protected override machineStep: StepFunction = (state) => {
    steps++;
    return {
      state,
      effects: [{ kind: "position", reading: parked({ at: 1_700_000_000_000 + steps }), drive: null }],
      nextMs: 1,
      done: false,
    };
  };
}

afterAll(() => {
  setSystemTime();
});

describe("the step bound, through the actor", () => {
  it("E4: the buffer is written in full and one next poll is 15 s away", async () => {
    setSystemTime(new Date(1_700_000_000_000));
    const db = localDb(1);
    const storage = memoryStorage();
    const tesla = new FakeTesla();
    tesla.addAccount("default", "r", [{ id: 10, vehicle_id: 20, vin: "VIN1", state: "online", data: parked() }]);
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(tesla.fetch as never);
    const env = {
      DB: db.db,
      ENCRYPTION_KEY: "k",
      actors: {
        auth: () => ({
          getAccessContext: async () => ({
            token: tesla.issueAccess("default"),
            apiHost: GLOBAL_HOST,
            expiresAt: Date.now() + 3_600_000,
          }),
          forceRefresh: async () => true,
        }),
      },
    };
    const actor = new RestlessVehicle(storage, env as unknown as AppEnv);
    await storage.put("carId", 1);
    await actor.alarm();
    fetchSpy.mockRestore();

    expect(steps).toBeGreaterThan(1);
    expect(storage.data.get("buffer")).toBeUndefined();
    expect(db.count("positions")).toBe(steps);
    expect(storage.alarm()! - Date.now()).toBe(15_000);
    db.close();
  });
});
