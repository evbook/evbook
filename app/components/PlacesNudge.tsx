/**
 * The overview's one-time introduction to Places, for an owner who has none.
 *
 * Places are what turn "Musterstraße 12" into "Home" and what price home charging,
 * yet nothing outside the Places page used to say they exist. The overview is the
 * page every owner opens, so it says so here — once, until a place exists or the
 * card is put away. When the most-visited list already has a spot that looks like
 * home, the card offers that spot itself, pin and name filled in.
 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { MapPin, Plus, X } from "lucide-react";
import type { PlaceStatsDto } from "@shared/api-types";
import { api } from "@/lib/api";
import { browserStorage } from "@/lib/storage";
import { newPlaceHref, PLACES_HREF } from "@/lib/placeLinks";
import { useGeofences } from "@/hooks/useAppSettings";
import { Card } from "@/components/ui/card";

const DISMISSED_KEY = "evbook.placesNudge";

function readDismissed(): boolean {
  try {
    return browserStorage.getItem(DISMISSED_KEY) === "dismissed";
  } catch {
    return false;
  }
}

export function PlacesNudge() {
  const [dismissed, setDismissed] = useState(readDismissed);
  const geofences = useGeofences();
  const none = geofences.data != null && geofences.data.length === 0;
  // The same request the Places page opens with, so the visit there is cached.
  const places = useQuery({
    queryKey: ["place-stats", 10],
    queryFn: () => api<PlaceStatsDto>("/api/v1/stats/places?limit=10"),
    enabled: none && !dismissed,
  });

  if (!none || dismissed) return null;

  const home = places.data?.topPlaces.find((place) => place.category === "home" && place.geofence === null);
  const homeHref = home ? newPlaceHref({ latitude: home.latitude, longitude: home.longitude, name: "Home" }) : null;

  const dismiss = () => {
    setDismissed(true);
    try {
      browserStorage.setItem(DISMISSED_KEY, "dismissed");
    } catch {
      // Private mode: it stays away for this visit, which is all that can be done.
    }
  };

  return (
    <Card className="relative flex flex-col gap-4 p-5 pr-12 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex items-start gap-3">
        <MapPin className="mt-0.5 size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <div className="space-y-1">
          <p className="text-sm font-medium">Name the places you park and charge</p>
          <p className="text-sm text-muted-foreground">
            Give Home a name and a price, and drives there read “Home” and charging there is costed for you.
          </p>
        </div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2 pl-8 sm:pl-0">
        {homeHref && (
          <Link
            to={homeHref}
            className="inline-flex h-9 items-center gap-2 rounded-full bg-primary px-4 text-sm font-medium text-primary-foreground shadow-button transition-colors hover:bg-primary/90 [&_svg]:size-4"
          >
            <Plus aria-hidden="true" /> Add Home
          </Link>
        )}
        <Link
          to={PLACES_HREF}
          className={
            homeHref
              ? "inline-flex h-9 items-center rounded-full border px-4 text-sm font-medium transition-colors hover:bg-accent"
              : "inline-flex h-9 items-center rounded-full bg-primary px-4 text-sm font-medium text-primary-foreground shadow-button transition-colors hover:bg-primary/90"
          }
        >
          {homeHref ? "See all places" : "Go to Places"}
        </Link>
      </div>
      <button
        type="button"
        onClick={dismiss}
        aria-label="Hide this tip"
        className="absolute right-3 top-3 rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      >
        <X className="size-4" aria-hidden="true" />
      </button>
    </Card>
  );
}
