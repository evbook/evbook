import { ActionFailed } from "@/components/LoadFailed";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment } from "react";
import type { CarDto, CarSettingsDto } from "@shared/api-types";
import { canDo, hasFeature } from "@shared/capabilities";
import { decodeVin, vinDetailRows } from "@shared/vin";
import { vehicleDetailRows } from "@shared/vehicleDetails";
import { formatDate } from "@/lib/datetime";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { useSettings } from "@/hooks/useAppSettings";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Select } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Field, ToggleField, FIELD_GRID } from "./fields";
import {
  IDLE_MINUTES_RANGE,
  IDLE_MINUTE_CHOICES,
  SILENCE_MINUTES_RANGE,
  SILENCE_MINUTE_CHOICES,
  withinMinutes,
} from "@shared/sleep";

/**
 * The sleep timings offered, in minutes, within what the API accepts (idle
 * 3–60, silent 12–90) and with the defaults (15 and 21) among them.
 */
/**
 * The options, with a stored value the list does not offer added in its place,
 * so the select never lies. One outside what the API accepts (an older
 * setting) is shown but cannot be chosen again (review L9).
 */
function choicesWithStored(
  choices: readonly number[],
  stored: number,
  range: { min: number; max: number },
): { minutes: number; allowed: boolean }[] {
  const all = choices.includes(stored) ? [...choices] : [...choices, stored].sort((a, b) => a - b);
  return all.map((minutes) => ({ minutes, allowed: withinMinutes(range, minutes) }));
}

/**
 * What the VIN says about the car, beside the settings it also decides.
 *
 * Every value is monospaced, not just the VIN: they are all read off the same
 * seventeen characters. They start at one left edge rather than ending at one
 * right edge, because these lines are nothing like the same length — ranged
 * right, each label sat its own distance from its value.
 */
function VehicleDetails({ car, className }: { car: CarDto; className?: string }) {
  // The rated range and sprint rows follow the unit of length: EPA and 0–60 in
  // miles, WLTP and 0–100 in kilometres.
  const { unitOfLength } = useSettings();
  const vinRows = vinDetailRows(decodeVin(car.vin), { unitOfLength });
  // A VIN EVBook cannot decode (any make but Tesla) says nothing; then what the
  // provider reports about the car fills the same list. A first registration is
  // a day, so it is placed at noon UTC and formatted in UTC: no zone moves it.
  const rows =
    vinRows.length === 0 && car.details
      ? vehicleDetailRows(car, car.details, (day) => formatDate(Date.parse(`${day}T12:00:00Z`), "date", "UTC"))
      : vinRows;
  return (
    <dl className={cn("grid grid-cols-[auto_1fr] gap-x-8 gap-y-1.5 text-sm", className)}>
      <dt className="text-muted-foreground">VIN</dt>
      <dd className="font-mono text-xs leading-5">{car.vin}</dd>
      {rows.map((row) => (
        <Fragment key={row.label}>
          <dt className="text-muted-foreground">{row.label}</dt>
          <dd className="font-mono text-xs leading-5">{row.value}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

export function CarSettingsCard({ car }: { car: CarDto }) {
  const queryClient = useQueryClient();
  const { data } = useQuery({
    queryKey: ["car-settings", car.id],
    queryFn: () => api<CarSettingsDto>(`/api/v1/cars/${car.id}/settings`),
  });
  const save = useMutation({
    mutationFn: (patch: Partial<CarSettingsDto>) =>
      api<CarSettingsDto>(`/api/v1/cars/${car.id}/settings`, { method: "PUT", body: JSON.stringify(patch) }),
    onSuccess: (updated) => {
      queryClient.setQueryData(["car-settings", car.id], updated);
      // "Log this car" rides along on the car itself, and the overview shows only
      // the cars it is on for — so the list has to be refetched, not just this
      // card's copy of the settings.
      void queryClient.invalidateQueries({ queryKey: ["cars"] });
      // The as-new capacity is what battery health is measured against, and the
      // overview keeps its copy of that for an hour.
      void queryClient.invalidateQueries({ queryKey: ["overview-health", car.id] });
    },
  });

  const title = car.name ?? `VIN …${car.vin.slice(-6)}`;
  const packCandidates = decodeVin(car.vin).packCandidates;
  // The sleep settings tune how EVBook lets a car fall asleep; a car with no
  // sleep to protect (a Volvo) has nothing for them to do.
  const sleeps = canDo(car.provider, "sleep");
  const freeSupercharging = hasFeature(car.provider, "freeSupercharging");

  if (!data) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>{title}</CardTitle>
        </CardHeader>
        {save.isError && (
          <CardContent className="pb-0">
            <ActionFailed mutation={save} what="save the change" />
          </CardContent>
        )}
        <CardContent>
          <Skeleton className="h-40" />
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        {sleeps && (
          <CardDescription>
            Sleep settings decide how aggressively EVBook stops polling so the car can rest. The defaults are safe.
          </CardDescription>
        )}
      </CardHeader>
      {/*
        The details column is sized to its own longest line rather than to half
        the card, so the settings keep the width they need and a label sits near
        the value it names instead of across a gap from it.
      */}
      <CardContent className="grid gap-x-10 gap-y-8 lg:grid-cols-[minmax(0,1fr)_auto]">
        {/*
          What the VIN says stays first in the source — it is what the card is
          about, and on a phone it should still be read before the switches — but
          on a desktop it moves to the right, where the settings do not need the
          width.
        */}
        <VehicleDetails car={car} className="lg:order-last lg:border-l lg:pl-10" />
        <div className={cn(FIELD_GRID, "sm:grid-cols-2")}>
          {/* The master switch spans the pair below it, because it governs them. */}
          <ToggleField
            label="Log this car"
            hint="Turning this off stops all polling for this vehicle."
            id={`enabled-${car.id}`}
            checked={data.enabled}
            onCheckedChange={(enabled) => save.mutate({ enabled })}
            className="sm:col-span-2"
          />
          {sleeps && (
            <>
              <Field
                label="Idle time before sleeping"
                hint="How long the car must sit idle, with nothing keeping it awake, before EVBook stops polling it."
                htmlFor={`idle-${car.id}`}
              >
                <Select
                  id={`idle-${car.id}`}
                  value={String(data.suspendAfterIdleMin)}
                  onChange={(e) => save.mutate({ suspendAfterIdleMin: Number(e.target.value) })}
                >
                  {choicesWithStored(IDLE_MINUTE_CHOICES, data.suspendAfterIdleMin, IDLE_MINUTES_RANGE).map(
                    ({ minutes, allowed }) => (
                      <option key={minutes} value={minutes} disabled={!allowed}>
                        {minutes} min
                      </option>
                    ),
                  )}
                </Select>
              </Field>
              <Field
                label="Time to stay silent"
                hint="How long EVBook leaves the car alone so it can fall asleep. Under 12 minutes a Tesla never does."
                htmlFor={`silent-${car.id}`}
              >
                <Select
                  id={`silent-${car.id}`}
                  value={String(data.suspendMin)}
                  onChange={(e) => save.mutate({ suspendMin: Number(e.target.value) })}
                >
                  {choicesWithStored(SILENCE_MINUTE_CHOICES, data.suspendMin, SILENCE_MINUTES_RANGE).map(
                    ({ minutes, allowed }) => (
                      <option key={minutes} value={minutes} disabled={!allowed}>
                        {minutes} min
                      </option>
                    ),
                  )}
                </Select>
              </Field>
              <ToggleField
                label="Must be locked to sleep"
                hint="An unlocked car is kept awake, and read, until it is locked."
                id={`locked-${car.id}`}
                checked={data.reqNotUnlocked}
                onCheckedChange={(reqNotUnlocked) => save.mutate({ reqNotUnlocked })}
                className="sm:col-span-2"
              />
            </>
          )}
          {freeSupercharging && (
            <ToggleField
              label="Free supercharging"
              hint="Bills Tesla-branded charging at zero cost."
              id={`suc-${car.id}`}
              checked={data.freeSupercharging}
              onCheckedChange={(freeSupercharging) => save.mutate({ freeSupercharging })}
            />
          )}
          {/* No LFP switch: the pack chemistry is the VIN's to answer (see the
              Battery line in the details), not the owner's. The pack itself is
              different — where the VIN names two, only the owner knows which
              one is in the car, and the answer anchors degradation since new. */}
          {packCandidates && (
            <div className="sm:col-span-2">
              <Field
                label="Battery pack"
                hint="The VIN leaves more than one pack possible. The one the car really has anchors its degradation since new."
                htmlFor={`pack-${car.id}`}
              >
                <Select
                  id={`pack-${car.id}`}
                  value={String(data.usableWhenNewKwh ?? "")}
                  onChange={(e) =>
                    save.mutate({ usableWhenNewKwh: e.target.value === "" ? null : Number(e.target.value) })
                  }
                >
                  <option value="">Not sure — average the possibilities</option>
                  {packCandidates.map((candidate) => (
                    <option key={candidate.pack} value={candidate.usableWhenNewKwh}>
                      {candidate.pack} — ≈ {candidate.usableWhenNewKwh} kWh usable
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
