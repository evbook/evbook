/**
 * Links into the Places page from everywhere else in the app.
 *
 * Most owners never open Places, so the pages that show a spot the car keeps
 * going to — or a charge nobody priced — carry the way there themselves. Every
 * one of them builds its link here, so "add this spot" opens the same form with
 * the same pin and name wherever it was clicked.
 */

/** The Places page, where the most-visited spots wait to be named. */
export const PLACES_HREF = "/geofences";

/** One geofence's edit form, where its name, radius and prices are set. */
export function editPlaceHref(id: number): string {
  return `/geofences/${id}`;
}

/**
 * The new-geofence form with the pin already on the spot and, when the spot has
 * one, the name it goes by. Null without a position: a form that opens on the
 * car instead of the spot would add the wrong place.
 */
export function newPlaceHref(spot: {
  latitude: number | null | undefined;
  longitude: number | null | undefined;
  name?: string | null;
}): string | null {
  if (spot.latitude == null || spot.longitude == null) return null;
  const params = new URLSearchParams({ lat: String(spot.latitude), lon: String(spot.longitude) });
  // "Unknown" is the label of a spot the geocoder could not name, not a name.
  if (spot.name && spot.name !== "Unknown") params.set("name", spot.name);
  return `/geofences/new?${params.toString()}`;
}
