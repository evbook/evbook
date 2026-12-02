import { useQuery } from "@tanstack/react-query";
import type { CarDto, GeofenceDto, GlobalSettingsDto, VersionInfoDto } from "@shared/api-types";
import { api } from "@/lib/api";

/** Global settings drive every unit and date format, so most pages need them. */
export function useAppSettings() {
  return useQuery({
    queryKey: ["settings"],
    queryFn: () => api<GlobalSettingsDto>("/api/v1/settings"),
    staleTime: 60_000,
  });
}

/**
 * The settings, for a page inside `Shell`. The shell renders no page until they
 * are in — a failure gets its own message and a retry — so a page there never
 * has to draw against placeholder units or the browser's time zone. Outside the
 * shell (the first-run import and connect screens) use `useAppSettings`.
 */
export function useSettings(): GlobalSettingsDto {
  return useAppSettings().data!;
}

/**
 * What version this instance runs, and what the last update check found.
 *
 * Nothing here does the checking — the server does that once a day from its
 * cron, so this is a cheap read of what it already knows. Kept for an hour,
 * because the answer changes at most daily and every page mounts the shell.
 */
export function useVersion({
  watch = false,
}: {
  /** Whether to keep asking; a function is handed each answer, so it can say when to stop. */
  watch?: boolean | ((info: VersionInfoDto | undefined) => boolean);
} = {}) {
  return useQuery({
    queryKey: ["version"],
    queryFn: () => api<VersionInfoDto>("/api/v1/version"),
    staleTime: 60 * 60_000,
    // `watch` is somebody waiting for an update to land (hooks/useUpdateFlow.ts):
    // only then is it worth asking again before the hour is up.
    refetchInterval: (query) => ((typeof watch === "function" ? watch(query.state.data) : watch) ? 5000 : false),
  });
}

export function useCars() {
  return useQuery({
    queryKey: ["cars"],
    queryFn: () => api<CarDto[]>("/api/v1/cars"),
    staleTime: 60_000,
  });
}

/** The named places, already sorted by name — what the location filters offer. */
export function useGeofences() {
  return useQuery({
    queryKey: ["geofences"],
    queryFn: () => api<GeofenceDto[]>("/api/v1/geofences"),
    staleTime: 60_000,
  });
}
