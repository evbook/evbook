import { defineConfig, devices } from "@playwright/test";
import { APP_URL, ARTIFACT_DIR, STORIES_DIR, VIEWPORTS } from "./harness/env";

const VIDEO = process.env.E2E_VIDEO === "1";

/**
 * User-story suite for the local stack. `harness/global-setup.ts` builds the SPA,
 * seeds three local SQLite databases and starts the mock Tesla API plus three
 * Node servers, so a run needs nothing but this repo.
 *
 * Every story runs at both sizes; screenshots and screencasts are written next
 * to the story they document.
 */
export default defineConfig({
  testDir: STORIES_DIR,
  testMatch: "**/*.spec.ts",
  outputDir: `${ARTIFACT_DIR}/test-results`,
  globalSetup: "./harness/global-setup.ts",
  globalTeardown: "./harness/global-teardown.ts",
  // Stories share one seeded database, and several of them write to it.
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  reporter: [
    ["list"],
    ["html", { outputFolder: `${ARTIFACT_DIR}/report`, open: "never" }],
    ["json", { outputFile: `${ARTIFACT_DIR}/results.json` }],
  ],
  use: {
    baseURL: APP_URL,
    trace: "retain-on-failure",
    screenshot: "off",
    // The service worker fetches map tiles itself (app/sw.js), and a request
    // it makes never reaches `page.route` — so with it running, the tile stub
    // in harness/story.ts is bypassed and the run downloads real OSM tiles.
    serviceWorkers: "block",
    locale: "en-GB",
    timezoneId: "Europe/Berlin",
    // Screencast of every story, sized to the viewport under test — with
    // E2E_VIDEO=1. Recording every story was a good part of a run's time, and
    // the screencasts are not kept in the repository.
    video: VIDEO ? { mode: "on", size: VIEWPORTS.desktop } : "off",
  },
  projects: [
    {
      name: "desktop",
      use: {
        ...devices["Desktop Chrome"],
        viewport: VIEWPORTS.desktop,
        video: VIDEO ? { mode: "on", size: VIEWPORTS.desktop } : "off",
      },
    },
    {
      // iPhone 16 portrait, driven by Chromium so one browser download covers both.
      name: "mobile",
      use: {
        ...devices["Desktop Chrome"],
        viewport: VIEWPORTS.mobile,
        deviceScaleFactor: 3,
        isMobile: true,
        hasTouch: true,
        video: VIDEO ? { mode: "on", size: VIEWPORTS.mobile } : "off",
      },
    },
  ],
});
