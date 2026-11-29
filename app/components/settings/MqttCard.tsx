import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { MqttSettingsDto, MqttSettingsPatch } from "@shared/api-types";
import { api, ApiRequestError } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { RELEASE_REPO } from "@shared/version";
import { Field, ToggleField, FIELD_GRID } from "./fields";

/**
 * The MQTT publisher (docs/mqtt.md), only where it runs: the Node server.
 * Changes save like everywhere else in Settings, without a button: the switch
 * at once, a text field when you leave it (or press Enter) — not on every key,
 * because a half-typed address would be tried as a broker each time.
 */
export function MqttCard({ mqtt }: { mqtt: MqttSettingsDto }) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState({ url: mqtt.url, username: mqtt.username, password: "", prefix: mqtt.prefix });
  const save = useMutation({
    mutationFn: (patch: MqttSettingsPatch) =>
      api<MqttSettingsDto>("/api/v1/mqtt", { method: "PUT", body: JSON.stringify(patch) }),
    onSuccess: (updated, patch) => {
      queryClient.setQueryData(["mqtt"], updated);
      // Show what was stored, which may differ from what was typed: "/home/" is kept as "home".
      setForm((f) => ({
        url: patch.url !== undefined ? updated.url : f.url,
        username: patch.username !== undefined ? updated.username : f.username,
        prefix: patch.prefix !== undefined ? updated.prefix : f.prefix,
        password: patch.password !== undefined ? "" : f.password,
      }));
    },
  });
  const connection = mqttState(mqtt);

  /** Saves one field when it differs from what is stored; the password only when something was typed. */
  const commit = (field: "url" | "username" | "prefix" | "password") => {
    const value = form[field];
    if (field === "password" ? value === "" : value === mqtt[field]) return;
    save.mutate({ [field]: value });
  };
  const fieldProps = (field: "url" | "username" | "prefix" | "password") => ({
    id: `mqtt-${field}`,
    value: form[field],
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [field]: e.target.value }),
    onBlur: () => commit(field),
    onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === "Enter") commit(field);
    },
    autoComplete: field === "password" ? "new-password" : "off",
    spellCheck: false,
  });

  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-4">
          <div>
            <CardTitle>MQTT</CardTitle>
            <CardDescription>
              Sends each car&apos;s values to your MQTT broker every 30 seconds, for Home Assistant, Node-RED and the
              like. Only what changed is sent, retained. Changes save as you leave a field.{" "}
              <a className="underline underline-offset-2" href={MQTT_DOCS} target="_blank" rel="noreferrer">
                Topics
              </a>
            </CardDescription>
          </div>
          {mqtt.enabled && <Badge variant={connection.variant}>{connection.text}</Badge>}
        </div>
      </CardHeader>
      <CardContent className="space-y-6">
        <ToggleField
          id="mqtt-enabled"
          label="Publish to MQTT"
          checked={mqtt.enabled}
          onCheckedChange={(on) => save.mutate({ enabled: on })}
          hint={
            mqtt.enabled && mqtt.status?.error
              ? mqtt.status.error
              : mqtt.url === ""
                ? "Enter the broker below, then turn this on."
                : undefined
          }
        />
        <div className={cn(FIELD_GRID, "sm:grid-cols-2")}>
          <Field label="Broker" htmlFor="mqtt-url" hint="mqtt://host:1883, or mqtts:// with TLS.">
            <Input {...fieldProps("url")} placeholder="mqtt://192.168.1.10:1883" />
          </Field>
          <Field
            label="Topic prefix"
            htmlFor="mqtt-prefix"
            hint={`Topics read ${form.prefix || "evbook"}/cars/1/battery_level_pct.`}
          >
            <Input {...fieldProps("prefix")} placeholder="evbook" />
          </Field>
          <Field label="User name" htmlFor="mqtt-username">
            <Input {...fieldProps("username")} />
          </Field>
          <Field
            label="Password"
            htmlFor="mqtt-password"
            hint={mqtt.passwordSet ? "Stored, encrypted. Type a new one to replace it." : "Stored encrypted."}
          >
            <div className="flex gap-2">
              <Input {...fieldProps("password")} type="password" placeholder={mqtt.passwordSet ? "••••••••" : ""} />
              {mqtt.passwordSet && (
                <Button type="button" variant="outline" onClick={() => save.mutate({ password: null })}>
                  Forget
                </Button>
              )}
            </div>
          </Field>
        </div>
        {save.error && (
          <p className="text-sm text-destructive">
            {save.error instanceof ApiRequestError ? save.error.message : "Could not save the setting."}
          </p>
        )}
      </CardContent>
    </Card>
  );
}

const MQTT_DOCS = `https://github.com/${RELEASE_REPO}/blob/main/docs/mqtt.md`;

function mqttState(mqtt: MqttSettingsDto): { text: string; variant: "success" | "secondary" | "destructive" } {
  switch (mqtt.status?.state) {
    case "connected":
      return { text: "Connected", variant: "success" };
    case "error":
      return { text: "Not connected", variant: "destructive" };
    case "connecting":
      return { text: "Connecting", variant: "secondary" };
    default:
      return { text: "Off", variant: "secondary" };
  }
}
