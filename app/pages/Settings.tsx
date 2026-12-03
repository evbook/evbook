import { LoadFailed } from "@/components/LoadFailed";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { CarDto, GlobalSettingsDto, MqttSettingsDto, SessionInfo } from "@shared/api-types";
import { api } from "@/lib/api";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { PageHeader } from "@/components/PageHeader";
import { AccountsCard } from "@/components/settings/AccountsCard";
import { AppearanceCard } from "@/components/settings/AppearanceCard";
import { CarSettingsCard } from "@/components/settings/CarSettingsCard";
import { ConnectedAppsCard } from "@/components/settings/ConnectedAppsCard";
import { DataHealthCard } from "@/components/settings/DataHealthCard";
import { FeaturesCard } from "@/components/settings/FeaturesCard";
import { GlobalSettingsCard } from "@/components/settings/GlobalSettingsCard";
import { ImportHistoryCard } from "@/components/settings/ImportHistoryCard";
import { MqttCard } from "@/components/settings/MqttCard";
import { TelemetryCard } from "@/components/settings/TelemetryCard";
import { VersionCard } from "@/components/settings/VersionCard";

export function SettingsPage() {
  // Asked again on every visit, so the page shows what the server holds now. The
  // shell renders no page before settings are in, so here they always are.
  const settings = useQuery({
    queryKey: ["settings"],
    queryFn: () => api<GlobalSettingsDto>("/api/v1/settings"),
  }).data!;
  // The MCP server is on (`MCP=true`): the session, which App has loaded before any page, says so.
  const mcp = useQueryClient().getQueryData<SessionInfo>(["session"])?.mcp === true;
  const cars = useQuery({ queryKey: ["cars"], queryFn: () => api<CarDto[]>("/api/v1/cars") });
  // Asked again while switched on, so the badge follows the broker: often while it
  // is not connected yet, then every 30 s, the publisher's own pace, to notice a drop.
  const mqtt = useQuery({
    queryKey: ["mqtt"],
    queryFn: () => api<MqttSettingsDto>("/api/v1/mqtt"),
    refetchInterval: (query) =>
      !query.state.data?.enabled ? false : query.state.data.status?.state === "connected" ? 30_000 : 5_000,
  });

  /*
    Every card's chrome is on screen before its data: the cars render a sketched
    card while they load, and the cards below them need no request at all — so
    the page opens at its full length instead of growing out of one grey block.
  */
  return (
    <div className="space-y-6">
      <PageHeader title="Settings" description="Units, cars, data and the instance itself." />
      <LoadFailed queries={[cars]} />
      <GlobalSettingsCard settings={settings} />
      <AppearanceCard />
      <FeaturesCard settings={settings} />
      <AccountsCard />
      {cars.data ? (
        cars.data.map((car) => <CarSettingsCard key={car.id} car={car} />)
      ) : cars.isError ? null : (
        <Card>
          <CardHeader>
            <Skeleton className="h-6 w-40" />
          </CardHeader>
          <CardContent>
            <Skeleton className="h-40" />
          </CardContent>
        </Card>
      )}
      {/* Below the cars: it sends their values, and is set up once rather than visited. */}
      {mqtt.data?.available && <MqttCard mqtt={mqtt.data} />}
      {mcp && <ConnectedAppsCard />}
      <ImportHistoryCard />
      <DataHealthCard />
      <TelemetryCard settings={settings} />
      <VersionCard />
    </div>
  );
}
