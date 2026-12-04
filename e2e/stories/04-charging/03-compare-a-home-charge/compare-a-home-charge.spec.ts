import { expect, step, test } from "../../../harness/story";

/** See story.md — the car's sessions in the Home geo-fence. */
test("owner compares the latest charge at home with the others there", async ({ page, story }) => {
  await step("open the latest session at home from the list", async () => {
    await story.goto("/charges?q=Home&sort=date&dir=desc");
    // The newest one the logger saw: a reconstructed session has no figures to compare.
    const session = page
      .locator("tbody tr")
      .filter({ hasText: "Home" })
      .filter({ hasNotText: "Reconstructed" })
      .first();
    await session.getByRole("link", { name: "Details" }).click();
    await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
    await expect(page.getByText("Energy added").first()).toBeVisible();
    await story.shot("the latest session at home");
  });

  await step("the session against the average of the others", async () => {
    await expect(page.getByText("Same place", { exact: true })).toBeVisible();
    await expect(page.getByText(/other sessions in the same geo-fence/)).toBeVisible();
    const comparison = page.getByRole("region", { name: "This one against the others' average" });
    await expect(comparison.getByRole("row", { name: /Price per kWh/ })).toBeVisible();
    // The whole card in the picture: its bottom edge is the toggle for the list.
    await page.getByRole("button", { name: /^Show the \d+ sessions here$/ }).scrollIntoViewIfNeeded();
    await story.shot("against the average");
  });

  await step("the sessions here, opened on request", async () => {
    await page.getByRole("button", { name: /^Show the \d+ sessions here$/ }).click();
    await expect(page.getByRole("button", { name: "Hide the sessions" })).toHaveAttribute("aria-expanded", "true");
    const list = page.getByRole("region", { name: "Charging sessions at this place" });
    await expect(list.getByText("This session", { exact: true })).toBeVisible();
    expect(await list.locator("tbody tr").count()).toBeGreaterThan(10);
    // The top of the list under the sticky header, rather than its last rows.
    await page.getByRole("button", { name: "Hide the sessions" }).evaluate((el) => {
      el.scrollIntoView({ block: "start" });
      window.scrollBy(0, -80);
    });
    await story.shot("the sessions here");
  });
});
