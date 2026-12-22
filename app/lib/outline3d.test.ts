import { describe, expect, test } from "bun:test";
import { carModel } from "./carModel";
import { DEFAULT_POSE, POSE_LIMITS, VIEW, clampPose, drawCar, type Pose } from "./outline3d";

const poses: Pose[] = [-1, -0.5, 0, 0.5, 1].flatMap((turn) =>
  POSE_LIMITS.pitch.map((pitch) => ({ yaw: turn * POSE_LIMITS.yaw[1], pitch })),
);

describe("drawCar", () => {
  test("keeps each tyre on the side of the picture its reading is on, however the car is turned", () => {
    for (const pose of poses) {
      const { wheels } = drawCar(carModel(), pose);
      const hub = Object.fromEntries(wheels.map((wheel) => [wheel.corner, wheel.hub]));
      expect(hub.fl![0]).toBeLessThan(hub.fr![0]);
      expect(hub.rl![0]).toBeLessThan(hub.rr![0]);
      expect(hub.fl![1]).toBeLessThan(hub.rl![1]);
      expect(hub.fr![1]).toBeLessThan(hub.rr![1]);
    }
  });

  test("never draws outside the picture, nor a number that is not one", () => {
    for (const pose of poses) {
      const { contour, lines, shadow, wheels } = drawCar(carModel(), pose);
      const all = [contour, lines.visible, lines.hidden, shadow, ...wheels.map((wheel) => wheel.fill)].join("");
      expect(all).not.toContain("NaN");
      for (const [, x, y] of all.matchAll(/[ML](\S+) ([^MLZ]+)/g)) {
        expect(Number(x)).toBeWithin(0, VIEW.width);
        expect(Number(y)).toBeWithin(0, VIEW.height);
      }
    }
  });

  test("hides what the body covers: the far wheels, not the near one", () => {
    const { wheels } = drawCar(carModel(), DEFAULT_POSE);
    const wheel = (corner: string) => wheels.find((w) => w.corner === corner)!;
    expect(wheel("rl").detail.visible).not.toBe("");
    expect(wheel("rl").detail.hidden).toBe("");
    expect(wheel("fr").outline.hidden.length).toBeGreaterThan(wheel("fr").outline.visible.length);
    expect(wheel("fr").detail.visible).toBe("");
  });
});

test("clampPose stops the turn at its limits", () => {
  expect(clampPose({ yaw: 400, pitch: -10 })).toEqual({ yaw: POSE_LIMITS.yaw[1], pitch: POSE_LIMITS.pitch[0] });
});
