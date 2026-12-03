import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Download } from "lucide-react";
import type { DataHealthDto, TruncatedSessionDto } from "@shared/api-types";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { DateTime } from "@/components/DateTime";
import { Segmented } from "@/components/ui/segmented";
import { carName } from "@/components/CarSwitcher";
import { useCar } from "@/hooks/useCar";

/** The switch's value for the whole database rather than one car. */
const ALL = "all";

/** Table names as the rest of the app says them. */
const TABLE_LABELS: Record<string, string> = {
  cars: "Cars",
  drives: "Drives",
  charging_processes: "Charging sessions",
  charges: "Charging samples",
  positions: "Position samples",
  states: "State spans",
  updates: "Firmware updates",
  addresses: "Addresses",
  geofences: "Places",
};

const KIND_LABELS: Record<TruncatedSessionDto["kind"], string> = {
  drive: "Drive",
  charge: "Charge",
  state: "State",
  update: "Update",
};

/** The query string that scopes the counts and the downloads to one car; empty for every car. */
function carQuery(scope: string): string {
  return scope ? `?carId=${scope}` : "";
}

/**
 * The database talking about itself. Two questions that only get asked when
 * something feels wrong — is it all in here, and is any of it half-written — plus
 * the download that was already implemented and had no way to reach it.
 */
export function DataHealthCard() {
  // One car by default, the one every page is showing: that is what a person
  // exporting "my data" means, and a second car's history is not theirs to mix in.
  // The whole database is one click away and stays there only for this visit.
  const { carId, cars, choose } = useCar();
  const [everyCar, setEveryCar] = useState(false);
  const scope = everyCar ? "" : carId;
  const query = carQuery(scope);

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ["data-health", scope || ALL],
    queryFn: () => api<DataHealthDto>(`/api/v1/data-health${carQuery(scope)}`),
    // Waits for the car rather than counting every car's rows in the meantime.
    enabled: everyCar || Boolean(carId) || cars.length === 0,
    // Counting every position sample is a full scan of the biggest table in the
    // database, so this is read once and kept, not refreshed while you sit here.
    staleTime: 5 * 60_000,
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Data health</CardTitle>
        <CardDescription>
          What is in the database, and whether any row was left half-written — which a stopped import or a restart
          part-way through a drive can do. Each of these can be downloaded as CSV, so the history is never trapped in
          here.
        </CardDescription>
        {/* Shown with one car too: there "All cars" still adds the addresses no drive
            or charge of it points at. */}
        {cars.length > 0 && (
          <Segmented
            label="Export"
            className="mt-2 self-start"
            value={everyCar ? ALL : carId}
            onChange={(value) => {
              setEveryCar(value === ALL);
              if (value !== ALL) choose(value);
            }}
            options={[
              ...cars.map((car) => ({ value: String(car.id), label: carName(car) })),
              { value: ALL, label: "All cars" },
            ]}
          />
        )}
      </CardHeader>
      <CardContent className="space-y-6">
        {isLoading ? (
          <Skeleton className="h-40" />
        ) : isError || !data ? (
          // Not a skeleton: this query is deliberately never refetched, so a failure
          // left the card as a grey block that would never resolve.
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <span className="text-muted-foreground">Could not read the database.</span>
            <Button variant="outline" size="sm" onClick={() => void refetch()}>
              Try again
            </Button>
          </div>
        ) : (
          <>
            <div>
              {/*
                Not "last heard from the car". This is the newest position sample,
                and a sleeping car writes none — so on a car that has been resting
                for two days it would say the logger last heard from it two days
                ago, which is the wrong answer to the question the card exists for.
              */}
              <p className="text-sm font-medium">
                Last position logged:{" "}
                <span className="font-normal text-muted-foreground">
                  {data.lastSampleAt != null ? <DateTime at={data.lastSampleAt} /> : "never"}
                </span>
              </p>
              <p className="mb-2 text-xs text-muted-foreground">
                {everyCar ? "Across every car, and a resting one" : "A resting car"} records none — so this lags
                whenever the car has been left alone.
              </p>
              {/* Three columns, because nine tables divide by three and not by two — at
                  two, "Places" sat alone in a final row under a half-width rule. */}
              <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2 lg:grid-cols-3">
                {data.tables.map((row) => {
                  const label = TABLE_LABELS[row.table] ?? row.table;
                  return (
                    <div key={row.table} className="flex items-baseline justify-between gap-4 border-b py-1">
                      <dt className="text-muted-foreground">{label}</dt>
                      <dd className="flex items-baseline gap-3">
                        <span className="font-medium tabular-nums">{row.rows.toLocaleString()}</span>
                        {/*
                          The accessible name is the whole sentence, not the table
                          name: a link reading "Drives" in the body of a page whose
                          navigation also has a "Drives" is ambiguous to a reader
                          and to a screen reader both.
                        */}
                        <a
                          href={`/api/v1/export/${row.table}.csv${query}`}
                          download
                          aria-label={`Download ${label.toLowerCase()} as CSV`}
                          // Padded out to something a thumb can hit, pulled back in by
                          // the same amount so the row's rhythm does not change.
                          className="-my-1.5 -mr-2 inline-flex items-center gap-1 px-2 py-1.5 text-xs text-muted-foreground underline decoration-dotted hover:text-foreground hover:decoration-solid focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <Download className="size-3" aria-hidden="true" />
                          CSV
                        </a>
                      </dd>
                    </div>
                  );
                })}
              </dl>
            </div>

            <div>
              <p className="mb-2 text-sm font-medium">
                {data.truncatedCount === 0
                  ? "Nothing looks half-written."
                  : `${data.truncatedCount} ${data.truncatedCount === 1 ? "row looks" : "rows look"} half-written.`}
              </p>
              {data.truncatedCount === 0 ? (
                <p className="text-xs text-muted-foreground">
                  Every drive, charge, state span and firmware update that was started also got an end.
                </p>
              ) : (
                <>
                  <Table label="Rows that were left half-written">
                    <TableHeader>
                      <TableRow>
                        <TableHead>What</TableHead>
                        <TableHead>Started</TableHead>
                        <TableHead>Where</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {data.truncated.map((row) => (
                        <TableRow key={`${row.kind}-${row.id}`}>
                          <TableCell className="font-medium">{KIND_LABELS[row.kind]}</TableCell>
                          <TableCell className="tabular-nums">
                            <DateTime at={row.startAt} />
                          </TableCell>
                          <TableCell className="text-muted-foreground">
                            {row.label ?? "–"}
                            {row.last && " · the last thing logged"}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                  <p className="mt-2 text-xs text-muted-foreground">
                    {data.truncatedCount > data.truncated.length &&
                      `Showing the ${data.truncated.length} most recent. `}
                    Nothing is lost: they still show on the History timeline, ending in “now”. The lists and totals
                    leave them out, because an open row has no distance or cost to add.
                  </p>
                </>
              )}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
