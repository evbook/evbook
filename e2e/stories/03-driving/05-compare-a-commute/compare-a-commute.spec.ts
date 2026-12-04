import { expect, step, test } from "../../../harness/story";

/** See story.md — the weekday commute between the Home and Office geo-fences. */
test("owner compares today's commute with the other commutes", async ({ page, story }) => {
  await step("open the latest commute from the list", async () => {
    await story.goto("/drives?q=Office&sort=date&dir=desc");
    // The newest drive with both ends at Home and Office, in either direction.
    const commute = page.locator("tbody tr").filter({ hasText: "Home" }).filter({ hasText: "Office" }).first();
    await commute.getByRole("link", { name: "Details" }).click();
    await expect(page.getByRole("heading", { name: /Home|Office/ })).toBeVisible();
    await expect(page.getByText("Consumption").first()).toBeVisible();
    await story.shot("the latest commute");
  });

  await step("the commute against the average of the others", async () => {
    await expect(page.getByText("Same route", { exact: true })).toBeVisible();
    await expect(page.getByText(/other drives between the same two geo-fences/)).toBeVisible();
    const comparison = page.getByRole("region", { name: "This one against the others' average" });
    await expect(comparison.getByRole("row", { name: /Ø outside temperature/ })).toBeVisible();
    // The whole card in the picture: its bottom edge is the toggle for the list.
    await page.getByRole("button", { name: /^Show the \d+ drives on this route$/ }).scrollIntoViewIfNeeded();
    await story.shot("against the average");
  });

  await step("the drives on this route, opened on request", async () => {
    const toggle = page.getByRole("button", { name: /^Show the \d+ drives on this route$/ });
    await toggle.click();
    await expect(page.getByRole("button", { name: "Hide the drives" })).toHaveAttribute("aria-expanded", "true");
    const list = page.getByRole("region", { name: "Drives along this route" });
    await expect(list.getByText("This drive", { exact: true })).toBeVisible();
    expect(await list.locator("tbody tr").count()).toBeGreaterThan(10);
    // The top of the list under the sticky header, rather than its last rows.
    await page.getByRole("button", { name: "Hide the drives" }).evaluate((el) => {
      el.scrollIntoView({ block: "start" });
      window.scrollBy(0, -80);
    });
    await story.shot("the drives on this route");
  });
});
