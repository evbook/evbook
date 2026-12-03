import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { GlobalSettingsDto, MqttSettingsDto, SessionInfo } from "@shared/api-types";
import { api } from "@/lib/api";
import { PageHeader } from "@/components/PageHeader";
import { AppearanceCard } from "@/components/settings/AppearanceCard";
import { ConnectedAppsCard } from "@/components/settings/ConnectedAppsCard";
import { FeaturesCard } from "@/components/settings/FeaturesCard";
import { GlobalSettingsCard } from "@/components/settings/GlobalSettingsCard";
import { MqttCard } from "@/components/settings/MqttCard";
import { TelemetryCard } from "@/components/settings/TelemetryCard";
import { VersionCard } from "@/components/settings/VersionCard";

/**
 * The instance itself: units and time zone, the theme, optional features,
 * telemetry, the integrations that read the logbook from outside (MQTT, MCP)
 * and the version. The cars, their accounts and their data are on Cars.
 */
export function SettingsPage() {
  // Asked again on every visit, so the page shows what the server holds now. The
  // shell renders no page before settings are in, so here they always are.
  const settings = useQuery({
    queryKey: ["settings"],
    queryFn: () => api<GlobalSettingsDto>("/api/v1/settings"),
  }).data!;
  // The MCP server is on (Features): its apps are listed below. The demo has no OAuth, so no apps.
  const demo = useQueryClient().getQueryData<SessionInfo>(["session"])?.demo === true;
  const mcp = settings.mcp && !demo;
  // Asked again while switched on, so the badge follows the broker: often while it
  // is not connected yet, then every 30 s, the publisher's own pace, to notice a drop.
  const mqtt = useQuery({
    queryKey: ["mqtt"],
    queryFn: () => api<MqttSettingsDto>("/api/v1/mqtt"),
    refetchInterval: (query) =>
      !query.state.data?.enabled ? false : query.state.data.status?.state === "connected" ? 30_000 : 5_000,
  });

  return (
    <div className="space-y-6">
      <PageHeader title="Settings" description="Units, appearance, features, integrations and the instance itself." />
      <GlobalSettingsCard settings={settings} />
      <AppearanceCard />
      <FeaturesCard settings={settings} />
      <TelemetryCard settings={settings} />
      {/* Integrations: set up once rather than visited, so below what is changed often. */}
      {mqtt.data?.available && <MqttCard mqtt={mqtt.data} />}
      {mcp && <ConnectedAppsCard />}
      <VersionCard />
    </div>
  );
}
