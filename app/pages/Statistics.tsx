import { LoadFailed } from "@/components/LoadFailed";
import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { BatteryHealthDto, ChargingStatsDto, DriveStatsDto, Period, PeriodStatsDto } from "@shared/api-types";
import { hasFeature } from "@shared/capabilities";
import { statsWindow } from "@shared/timeBuckets";
import { api } from "@/lib/api";
import * as u from "@/lib/units";
import { cost, rate } from "@/lib/format";
import { bucketsWithData, periodTotals, spanLabel } from "@/lib/statsPrep";
import { useSettings } from "@/hooks/useAppSettings";
import { useCar } from "@/hooks/useCar";
import { useRangeContext } from "@/hooks/useRangeContext";
import { CarSwitcher } from "@/components/CarSwitcher";
import { StatTiles } from "@/components/StatTiles";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { PageHeader } from "@/components/PageHeader";
import { PeriodSection } from "@/components/statistics/PeriodSection";
import { DrivingCard } from "@/components/statistics/DrivingCard";
import { RangeCard } from "@/components/statistics/RangeCard";
import {
  AcDcCard,
  ChargeHeatmapCard,
  CostCard,
  DcTaperCard,
  SpendCard,
  TopLocationsCard,
} from "@/components/statistics/ChargingCards";

const HOUR = 3_600_000;

export function StatisticsPage() {
  const [period, setPeriod] = useState<Period>("month");
  const { car, carId, cars, choose, query: carsQuery } = useCar();
  const units = useSettings();
  const range = useRangeContext(units.timezone);

  /*
    One window for the whole page, sent explicitly to every card on it rather than
    left to each endpoint's own default. The roll-ups below fall back to the last
    year when asked without bounds, so an unbounded request had them answering for
    a different span than the table above them — grouping by year put a decade of
    totals beside one year of "AC vs DC" and "Top charging locations".

    Quantized to the hour, as the Overview's band is to the quarter: `range.now`
    steps every minute and these bounds reach every query key below, so following
    it to the minute would refetch the whole page sixty times an hour to move the
    edge of a window days or years wide.
  */
  const viewWindow = useMemo(() => statsWindow(period, Math.floor(range.now / HOUR) * HOUR), [period, range.now]);

  const params = new URLSearchParams({ period, from: String(viewWindow.from), to: String(viewWindow.to) });
  params.set("carId", carId);
  // Group weeks the way the date range picker slices them, so a week selected there
  // is one bucket here rather than parts of two.
  if (period === "week") params.set("weekStart", String(range.firstDay));
  // Keyed on the query string itself, as the drives and charges lists are: the key
  // then covers everything the request depends on by construction.
  const query = params.toString();

  const rollup = new URLSearchParams({ from: String(viewWindow.from), to: String(viewWindow.to) });
  rollup.set("carId", carId);
  const rollupQuery = rollup.toString();

  const stats = useQuery({
    queryKey: ["stats", query],
    queryFn: () => api<PeriodStatsDto>(`/api/v1/stats?${query}`),
    enabled: carId !== "",
  });
  const charging = useQuery({
    queryKey: ["stats-charging", rollupQuery],
    queryFn: () => api<ChargingStatsDto>(`/api/v1/stats/charging?${rollupQuery}`),
    enabled: carId !== "",
  });
  const drives = useQuery({
    queryKey: ["stats-drives", rollupQuery],
    queryFn: () => api<DriveStatsDto>(`/api/v1/stats/drives?${rollupQuery}`),
    enabled: carId !== "",
  });
  // The car's own range at 100 %, for the real-world range card to stand against.
  // The Health page's key, so moving between the two pages asks once.
  const health = useQuery({
    queryKey: ["battery-health", carId],
    queryFn: () => api<BatteryHealthDto>(`/api/v1/stats/battery-health?carId=${carId}`),
    enabled: carId !== "",
  });

  /*
    The frame — heading, selectors, tiles, every card and table header — is drawn
    before any request answers, so the page opens at its final shape and only the
    figures fill in. Each roll-up folds `pending` into its own loading state: the
    roll-ups wait for a car, and a query that has not started is not loading.
  */
  const pending = carsQuery.data == null;
  const statsLoading = stats.isLoading || pending;
  const chargingLoading = charging.isLoading || pending;
  const drivesLoading = drives.isLoading || pending;

  const buckets = (!pending && stats.data?.buckets) || [];
  const withData = bucketsWithData(buckets);
  const totals = periodTotals(withData);
  // Withheld until the car list is in, like the loading states above.
  const chargingData = chargingLoading ? undefined : charging.data;
  const drivesData = drivesLoading ? undefined : drives.data;
  const span = spanLabel(period);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Statistics"
        description={
          <>
            Usage and cost over {span}, grouped by period, in {units.timezone.replaceAll("_", " ")}.
          </>
        }
        actions={<CarSwitcher cars={cars} value={carId} onChange={choose} />}
      />
      <LoadFailed queries={[stats, charging, drives]} />

      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1.5">
          <Label htmlFor="period">Group by</Label>
          <Select id="period" className="w-36" value={period} onChange={(e) => setPeriod(e.target.value as Period)}>
            <option value="day">Day</option>
            <option value="week">Week</option>
            <option value="month">Month</option>
            <option value="year">Year</option>
          </Select>
        </div>
      </div>

      {/* "–" while loading, not a bold zero: an empty sum is an answer, and the
          tiles should not give it before the buckets have. */}
      <StatTiles
        stats={[
          { label: "Distance", value: statsLoading ? "–" : u.distance(totals.distanceKm, units) },
          {
            label: "Time driven",
            value: statsLoading ? "–" : u.duration(totals.durationMin != null ? totals.durationMin * 60 : null),
          },
          { label: "Energy charged", value: statsLoading ? "–" : u.energy(totals.energyChargedKwh) },
          {
            label: "Cost",
            value: statsLoading ? "–" : cost(totals.costCents, units.currency),
            hint:
              !statsLoading && totals.costCents != null && totals.pricedEnergyKwh != null && totals.pricedEnergyKwh > 0
                ? `${rate(totals.costCents / totals.pricedEnergyKwh, units.currency)} per kWh`
                : null,
          },
        ]}
      />

      <PeriodSection loading={statsLoading} buckets={withData} period={period} units={units} />

      <RangeCard
        loading={statsLoading}
        buckets={withData}
        period={period}
        units={units}
        span={span}
        estimateKm={health.data?.currentRangeAt100Km}
      />

      <DrivingCard data={drivesData} loading={drivesLoading} units={units} span={span} />

      <CostCard
        data={chargingData}
        units={units}
        span={span}
        // Only a car that tells a Supercharger from other DC charging has this
        // figure to give. Kept in the frame while the car list loads.
        superchargers={car == null || hasFeature(car.provider, "superchargerSessions")}
      />

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <AcDcCard data={chargingData} units={units} span={span} />
        <TopLocationsCard data={chargingData} loading={chargingLoading} units={units} span={span} />
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <ChargeHeatmapCard data={chargingData} units={units} span={span} />
        <DcTaperCard data={chargingData} loading={chargingLoading} span={span} />
      </div>

      <SpendCard data={chargingData} loading={chargingLoading} units={units} span={span} />
    </div>
  );
}
