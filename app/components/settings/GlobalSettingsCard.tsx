import { ActionFailed } from "@/components/LoadFailed";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { GlobalSettingsDto } from "@shared/api-types";
import { CURRENCY_CODES, currencyLabel, type CurrencyCode } from "@shared/currency";
import { TIME_ZONES } from "@/lib/datetime";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Select } from "@/components/ui/select";
import { Field, FIELD_GRID } from "./fields";

const TIMEZONES = TIME_ZONES.length > 0 ? TIME_ZONES : ["UTC"];

export function GlobalSettingsCard({ settings }: { settings: GlobalSettingsDto }) {
  const queryClient = useQueryClient();
  const save = useMutation({
    mutationFn: (patch: Partial<GlobalSettingsDto>) =>
      api<GlobalSettingsDto>("/api/v1/settings", { method: "PUT", body: JSON.stringify(patch) }),
    onSuccess: (updated) => {
      queryClient.setQueryData(["settings"], updated);
      // Efficiency may have been recomputed against the new preferred range.
      queryClient.invalidateQueries({ queryKey: ["cars"] });
      // Battery health is measured in that range too, and the overview keeps its
      // copy for an hour.
      void queryClient.invalidateQueries({ queryKey: ["overview-health"] });
    },
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle>General</CardTitle>
        <CardDescription>Units and display preferences. Changes save immediately.</CardDescription>
      </CardHeader>
      {save.isError && (
        <CardContent className="pb-0">
          <ActionFailed mutation={save} what="save the change" />
        </CardContent>
      )}
      {/* Six settings: three units, then three preferences — which is the order
          they already came in, so the columns fall out along that seam. */}
      <CardContent className={cn(FIELD_GRID, "sm:grid-cols-2 lg:grid-cols-3")}>
        <Field label="Distance" htmlFor="length">
          <Select
            id="length"
            value={settings.unitOfLength}
            onChange={(e) => save.mutate({ unitOfLength: e.target.value as "km" | "mi" })}
          >
            <option value="km">Kilometres</option>
            <option value="mi">Miles</option>
          </Select>
        </Field>
        <Field label="Temperature" htmlFor="temp">
          <Select
            id="temp"
            value={settings.unitOfTemperature}
            onChange={(e) => save.mutate({ unitOfTemperature: e.target.value as "C" | "F" })}
          >
            <option value="C">Celsius</option>
            <option value="F">Fahrenheit</option>
          </Select>
        </Field>
        <Field label="Tyre pressure" htmlFor="pressure">
          <Select
            id="pressure"
            value={settings.unitOfPressure}
            onChange={(e) => save.mutate({ unitOfPressure: e.target.value as "bar" | "psi" })}
          >
            <option value="bar">bar</option>
            <option value="psi">psi</option>
          </Select>
        </Field>
        <Field
          label="Currency"
          hint="What every cost is shown in, for every car. Amounts are stored as plain numbers, so switching relabels them — nothing is converted."
          htmlFor="currency"
        >
          <Select
            id="currency"
            value={settings.currency}
            onChange={(e) => save.mutate({ currency: e.target.value as CurrencyCode })}
          >
            {CURRENCY_CODES.map((code) => (
              <option key={code} value={code}>
                {currencyLabel(code)}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label="Preferred range"
          hint="Which range figure to show and to derive efficiency from. Changing this recalculates efficiency."
          htmlFor="range"
        >
          <Select
            id="range"
            value={settings.preferredRange}
            onChange={(e) => save.mutate({ preferredRange: e.target.value as "ideal" | "rated" })}
          >
            <option value="rated">Rated</option>
            <option value="ideal">Ideal</option>
          </Select>
        </Field>
        <Field label="Time zone" hint="Used to group statistics into days, weeks and months." htmlFor="tz">
          <Select id="tz" value={settings.timezone} onChange={(e) => save.mutate({ timezone: e.target.value })}>
            {!TIMEZONES.includes(settings.timezone) && <option value={settings.timezone}>{settings.timezone}</option>}
            {TIMEZONES.map((zone) => (
              <option key={zone} value={zone}>
                {zone}
              </option>
            ))}
          </Select>
        </Field>
      </CardContent>
    </Card>
  );
}
