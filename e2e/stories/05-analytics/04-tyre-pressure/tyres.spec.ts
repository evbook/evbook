import { expect, step, test } from "../../../harness/story";

/** See story.md. */
test("owner spots a slow leak from the tyre history", async ({ page, story }) => {
  // The car then stands still in its resting pose instead of turning into it.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await step("the dot on the navigation, from any page", async () => {
    await story.goto("/drives");
    // Desktop shows it on the Insights menu in the header, a phone on the
    // Insights tab in the bottom bar: the one that is visible either way.
    const insights = page.getByRole("button", { name: /Insights/ });
    await expect(insights).toHaveAccessibleName(/tyre needs attention/);
    await expect(insights.getByTestId("tyre-attention-dot")).toBeVisible();
    await story.shot("dot on insights");
  });

  await step("Health carries the dot in the menu", async () => {
    await page.getByRole("button", { name: /Insights/ }).click();
    const health = page.getByRole("link", { name: /Health/ });
    await expect(health).toHaveAccessibleName(/tyre needs attention/);
    await expect(health.getByTestId("tyre-attention-dot")).toBeVisible();
    await story.shot("dot on health");
    await health.click();
    await expect(page.getByRole("heading", { name: "Health" })).toBeVisible();
  });

  await step("the tyre tile", async () => {
    const tile = page.getByTestId("tyre-tile");
    await expect(tile.getByTestId("tyre-rl")).toHaveAttribute("data-status", "low");
    await expect(tile.getByTestId("tyre-rl")).toContainText("2.40 bar");
    await expect(tile.getByTestId("tyre-rl")).toContainText("Recommended 2.90 bar");
    for (const corner of ["fl", "fr", "rr"]) {
      await expect(tile.getByTestId(`tyre-${corner}`)).toHaveAttribute("data-status", "ok");
    }
    // The drawing: four wheels, and a sideways drag turns the car.
    const car = tile.getByTestId("tyre-car");
    await expect(car.locator("[data-corner]")).toHaveCount(4);
    await car.scrollIntoViewIfNeeded();
    const hub = car.locator('[data-corner="rl"] circle');
    const before = await hub.getAttribute("cx");
    const box = (await car.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 - 60, box.y + box.height / 2);
    await page.mouse.up();
    await expect(hub).not.toHaveAttribute("cx", before!);
    await car.dblclick();
    await expect(hub).toHaveAttribute("cx", before!);
    await page.mouse.move(0, 0);
    // The low tyre, framed: on a phone the tile is taller than the screen.
    await tile.getByTestId("tyre-rl").evaluate((el) => el.scrollIntoView({ block: "center" }));
    await story.shot("tyre tile");
  });

  await step("how the status is decided", async () => {
    await page.getByRole("button", { name: "How tyre status is decided" }).click();
    await expect(page.getByText(/soft TPMS warning/)).toBeVisible();
    await story.shot("thresholds");
    await page.keyboard.press("Escape");
  });

  const history = page.getByTestId("tyre-history");

  await step("pressures over time", async () => {
    // Open from the start: a tyre is warning, and the slope is what to look at.
    await expect(history.getByRole("button", { name: "Pressures over time" })).toHaveAttribute("aria-expanded", "true");
    // Four tyres and one dashed recommendation: this car's is the same on both axles.
    const legend = history.getByRole("list", { name: "Lines on the chart" });
    await expect(legend.getByRole("listitem")).toHaveText([
      "Front left",
      "Front right",
      "Rear left",
      "Rear right",
      "Recommended 2.9 bar",
    ]);
    await expect(history.locator(".recharts-line-curve")).toHaveCount(5);
    await expect(history.locator(".recharts-line-curve[stroke-dasharray]")).toHaveCount(1);
    await page.mouse.move(0, 0);
    await history.locator(".recharts-surface").first().scrollIntoViewIfNeeded();
    await story.shot("pressures over thirty days");
  });

  await step("a year of it", async () => {
    await history.getByRole("button", { name: "12 months" }).click();
    await expect(history.getByRole("button", { name: "12 months" })).toHaveAttribute("aria-pressed", "true");
    await expect(history.getByText(/average of what was read in that week/)).toBeVisible();
    await expect(history.locator(".recharts-line-curve")).toHaveCount(5);
    await page.mouse.move(0, 0);
    await story.shot("pressures over twelve months");
  });

  await step("collapse the history", async () => {
    await history.getByRole("button", { name: "Pressures over time" }).click();
    await expect(history.locator(".recharts-line-curve")).toHaveCount(0);
    await story.shot("history collapsed");
  });
});
