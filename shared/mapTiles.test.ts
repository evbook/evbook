import { describe, expect, it } from "bun:test";
import { mapTilesFrom } from "./mapTiles";

describe("mapTilesFrom", () => {
  it("leaves the default alone when nothing is set", () => {
    expect(mapTilesFrom("", "")).toEqual({});
    expect(mapTilesFrom("   ", "Someone")).toEqual({});
  });

  it("takes an https template with its credit", () => {
    expect(
      mapTilesFrom(" https://api.maptiler.com/maps/streets/{z}/{x}/{y}.png?key=abc ", " © MapTiler © OpenStreetMap "),
    ).toEqual({
      tiles: {
        url: "https://api.maptiler.com/maps/streets/{z}/{x}/{y}.png?key=abc",
        attribution: "© MapTiler © OpenStreetMap",
      },
    });
  });

  it("credits the tile host when no attribution is given", () => {
    expect(mapTilesFrom("https://{s}.tiles.example/{z}/{x}/{y}{r}.png", "").tiles?.attribution).toBe("tiles.example");
  });

  it("ignores a template the maps could not use, and says why", () => {
    expect(mapTilesFrom("https://tiles.example/{z}/{x}.png", "").problem).toContain("{y}");
    expect(mapTilesFrom("http://tiles.example/{z}/{x}/{y}.png", "").problem).toContain("https");
    expect(mapTilesFrom("tiles.example/{z}/{x}/{y}.png", "").problem).toContain("not a URL");
    expect(mapTilesFrom("http://tiles.example/{z}/{x}/{y}.png", "").tiles).toBeUndefined();
  });
});
