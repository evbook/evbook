import { describe, expect, it } from "bun:test";
import { editPlaceHref, newPlaceHref } from "./placeLinks";

describe("newPlaceHref", () => {
  it("puts the pin on the spot and carries its name", () => {
    expect(newPlaceHref({ latitude: 52.52, longitude: 13.405, name: "Alexanderplatz 1" })).toBe(
      "/geofences/new?lat=52.52&lon=13.405&name=Alexanderplatz+1",
    );
  });

  it("leaves the name out when the spot has none, or only the geocoder's placeholder", () => {
    expect(newPlaceHref({ latitude: 1, longitude: 2 })).toBe("/geofences/new?lat=1&lon=2");
    expect(newPlaceHref({ latitude: 1, longitude: 2, name: "Unknown" })).toBe("/geofences/new?lat=1&lon=2");
  });

  it("gives no link without a position, rather than one that opens on the car", () => {
    expect(newPlaceHref({ latitude: null, longitude: 2, name: "Home" })).toBeNull();
    expect(newPlaceHref({ latitude: 1, longitude: undefined })).toBeNull();
  });

  it("keeps a zero coordinate, which is a place and not a missing one", () => {
    expect(newPlaceHref({ latitude: 0, longitude: 0 })).toBe("/geofences/new?lat=0&lon=0");
  });
});

describe("editPlaceHref", () => {
  it("opens the geofence's own form", () => {
    expect(editPlaceHref(7)).toBe("/geofences/7");
  });
});
