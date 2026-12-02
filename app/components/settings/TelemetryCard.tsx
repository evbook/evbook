import { ActionFailed } from "@/components/LoadFailed";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { GlobalSettingsDto } from "@shared/api-types";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Select } from "@/components/ui/select";
import { Field, FIELD_GRID } from "./fields";

/**
 * The telemetry level, in a card of its own rather than a seventh General
 * field: a privacy choice deserves room to say exactly what each option sends,
 * and "off" deserves to visibly be the default.
 */
export function TelemetryCard({ settings }: { settings: GlobalSettingsDto }) {
  const queryClient = useQueryClient();
  const save = useMutation({
    mutationFn: (patch: Partial<GlobalSettingsDto>) =>
      api<GlobalSettingsDto>("/api/v1/settings", { method: "PUT", body: JSON.stringify(patch) }),
    onSuccess: (updated) => queryClient.setQueryData(["settings"], updated),
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Telemetry</CardTitle>
        <CardDescription>
          Anonymous usage reporting to the EVBook project. Off by default; changes save immediately.
        </CardDescription>
      </CardHeader>
      {save.isError && (
        <CardContent className="pb-0">
          <ActionFailed mutation={save} what="save the change" />
        </CardContent>
      )}
      <CardContent className={cn(FIELD_GRID, "sm:grid-cols-2 lg:grid-cols-3")}>
        <Field
          label="Share"
          hint={
            settings.telemetryLevel === "off"
              ? "Nothing is recorded or sent."
              : settings.telemetryLevel === "minimal"
                ? "Installs, updates and critical errors, plus any feedback and survey answers you choose to send."
                : "Minimal, plus a daily anonymous snapshot: model and year, odometer, battery capacity and degradation, firmware, and database row counts."
          }
          htmlFor="telemetry"
        >
          <Select
            id="telemetry"
            value={settings.telemetryLevel}
            onChange={(e) => save.mutate({ telemetryLevel: e.target.value as GlobalSettingsDto["telemetryLevel"] })}
          >
            <option value="off">Off</option>
            <option value="minimal">Minimal — installs, updates, errors</option>
            <option value="extended">Extended — plus vehicle statistics</option>
          </Select>
        </Field>
        <p className="text-xs leading-snug text-muted-foreground sm:col-span-2 lg:self-center">
          Everything is sent by this instance in the background under a random id — never from your browser, and never
          the VIN, your location, names, addresses, or your Tesla account. Turning it off stops everything at once.
        </p>
      </CardContent>
    </Card>
  );
}
