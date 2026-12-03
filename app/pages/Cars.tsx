import { LoadFailed } from "@/components/LoadFailed";
import { useQuery } from "@tanstack/react-query";
import type { CarDto } from "@shared/api-types";
import { api } from "@/lib/api";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { PageHeader } from "@/components/PageHeader";
import { AccountsCard } from "@/components/settings/AccountsCard";
import { CarSettingsCard } from "@/components/settings/CarSettingsCard";
import { DataHealthCard } from "@/components/settings/DataHealthCard";
import { ImportHistoryCard } from "@/components/settings/ImportHistoryCard";

/**
 * Everything about the cars themselves: the accounts they are read through, each
 * car's own settings, and their history going in (import) and out (export). The
 * instance — units, theme, features, integrations, version — is on Settings.
 */
export function CarsPage() {
  const cars = useQuery({ queryKey: ["cars"], queryFn: () => api<CarDto[]>("/api/v1/cars") });

  /*
    Every card's chrome is on screen before its data: the cars render a sketched
    card while they load, and the cards below them need no request of their own
    to draw — so the page opens at its full length instead of growing out of one
    grey block.
  */
  return (
    <div className="space-y-6">
      <PageHeader title="Cars" description="Car accounts, each car's settings, and its history in and out." />
      <LoadFailed queries={[cars]} />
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
      <ImportHistoryCard />
      <DataHealthCard />
    </div>
  );
}
