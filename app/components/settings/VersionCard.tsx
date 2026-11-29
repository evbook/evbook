import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useLocation } from "react-router";
import type { VersionInfoDto } from "@shared/api-types";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { DateTime } from "@/components/DateTime";
import { UpdateDialog } from "@/components/UpdateDialog";
import { ONE_CLICK_UPDATES_DOCS } from "@/lib/updateNotice";
import { useUpdateFlow } from "@/hooks/useUpdateFlow";
import { BUILD } from "@/lib/build";
import { APP_VERSION } from "@shared/version";

/**
 * A version as Settings shows it: the number, the day its commit was made in
 * small print beside it, and the short git revision for whoever hovers — the
 * one detail that tells two builds of the same version apart.
 */
function VersionStamp({
  version,
  committedAt,
  revision,
}: {
  version: string;
  committedAt: number | null;
  revision: string | null;
}) {
  return (
    <span title={revision ? `Revision ${revision}` : undefined}>
      <span className="font-medium tabular-nums">{version}</span>
      {committedAt != null && (
        <DateTime at={committedAt} format="date" className="ml-2 text-xs text-muted-foreground" />
      )}
    </span>
  );
}

/**
 * What is installed, what is available, and a button to close the gap.
 *
 * The instance does the asking — once a day, from its cron — so this card is a
 * read of what it already knows, plus a button for the moment somebody wants
 * the answer now. When there is something newer, "Update" opens the dialog
 * that either installs it (after asking) or walks through doing so by hand;
 * see `components/UpdateDialog.tsx`.
 */
export function VersionCard() {
  const { hash } = useLocation();
  const queryClient = useQueryClient();
  const [updating, setUpdating] = useState(false);
  const flow = useUpdateFlow({ watching: updating });
  const data = flow.info;
  const check = useMutation({
    mutationFn: () => api<VersionInfoDto>("/api/v1/version/check", { method: "POST" }),
    onSuccess: (updated) => queryClient.setQueryData(["version"], updated),
  });
  // The update notice links here.
  const loaded = data !== undefined;
  useEffect(() => {
    if (hash === "#version") document.getElementById("version")?.scrollIntoView({ block: "start" });
  }, [hash, loaded]);
  // The stamp describes the build this page is; once the server has moved on
  // to another, it no longer describes what is installed.
  const build = data?.current === APP_VERSION ? BUILD : null;

  return (
    <Card id="version" className="scroll-mt-20">
      <CardHeader>
        <CardTitle>Version</CardTitle>
        <CardDescription>
          Which EVBook this is, and whether there is a newer one. The check is one request a day to the release tags on
          GitHub, made by the server rather than by your browser.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <dl className="grid gap-x-8 gap-y-1 text-sm sm:grid-cols-[auto_1fr]">
          <dt className="text-muted-foreground">Installed</dt>
          <dd>
            {data ? (
              <VersionStamp
                version={data.current}
                committedAt={build?.committedAt ?? null}
                revision={build?.revision ?? null}
              />
            ) : (
              <Skeleton className="inline-block h-4 w-16 align-middle" />
            )}
            {data && data.channel !== "stable" && (
              <span className="ml-2 text-muted-foreground">{data.channel} channel</span>
            )}
          </dd>
          <dt className="text-muted-foreground">Latest</dt>
          <dd>
            {!data ? (
              <Skeleton className="inline-block h-4 w-16 align-middle" />
            ) : data.checkDisabled ? (
              <span className="text-muted-foreground">Update checks are turned off for this instance.</span>
            ) : data.latest === null ? (
              <span className="text-muted-foreground">Not known yet — no check has managed to run.</span>
            ) : (
              <>
                <VersionStamp
                  version={data.latest}
                  committedAt={data.latestCommittedAt}
                  revision={data.latestRevision}
                />
                {data.releaseUrl && (
                  <a
                    href={data.releaseUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="ml-3 text-xs underline decoration-dotted underline-offset-2 hover:decoration-solid"
                  >
                    What’s new
                  </a>
                )}
                {!data.updateAvailable && <span className="ml-3 text-xs text-muted-foreground">up to date</span>}
              </>
            )}
          </dd>
          {data && !data.checkDisabled && (
            <>
              <dt className="text-muted-foreground">Updates</dt>
              <dd className="text-muted-foreground">
                {data.canInstall ? (
                  "One click, from here: installed through GitHub Actions"
                ) : data.platform === "cloudflare" ? (
                  <>
                    By hand, from a terminal.{" "}
                    <a
                      href={ONE_CLICK_UPDATES_DOCS}
                      target="_blank"
                      rel="noreferrer"
                      className="underline decoration-dotted underline-offset-2 hover:decoration-solid"
                    >
                      Set up one-click updates
                    </a>
                  </>
                ) : (
                  "By hand: a new image, pulled on the server"
                )}
              </dd>
            </>
          )}
          <dt className="text-muted-foreground">Last checked</dt>
          <dd className="text-muted-foreground">
            {!data ? (
              <Skeleton className="inline-block h-4 w-32 align-middle" />
            ) : data.checkedAt === null ? (
              "never"
            ) : (
              <DateTime at={data.checkedAt} />
            )}
          </dd>
        </dl>

        {flow.phase === "deploying" && (
          <p className="text-sm text-muted-foreground">
            Updating to {data?.latest}…{" "}
            {flow.run && (
              <a href={flow.run.url} target="_blank" rel="noreferrer" className="underline underline-offset-2">
                follow along on GitHub
              </a>
            )}
          </p>
        )}
        {flow.phase === "failed" && (
          <p className="text-sm text-destructive">
            The update finished with “{flow.run?.conclusion ?? "no conclusion"}” —{" "}
            {flow.run && (
              <a href={flow.run.url} target="_blank" rel="noreferrer" className="underline underline-offset-2">
                read the run on GitHub
              </a>
            )}
            . This instance is untouched.
          </p>
        )}
        {flow.phase === "landed" && (
          <p className="text-sm">EVBook {data?.current} is live. Reload to switch this page over to it.</p>
        )}

        <div className="flex flex-wrap items-center gap-3">
          {flow.phase === "landed" ? (
            <Button size="sm" onClick={() => window.location.reload()}>
              Reload
            </Button>
          ) : (
            flow.phase !== "idle" && (
              <Button size="sm" onClick={() => setUpdating(true)}>
                {flow.phase === "offer" ? `Update to ${data?.latest}` : "Show the update"}
              </Button>
            )
          )}
          {!data?.checkDisabled && (
            <Button variant="outline" size="sm" disabled={check.isPending} onClick={() => check.mutate()}>
              {check.isPending ? "Checking…" : "Check now"}
            </Button>
          )}
          {check.isError && <span className="text-sm text-muted-foreground">The check could not be made.</span>}
        </div>
      </CardContent>
      <UpdateDialog flow={flow} open={updating} onClose={() => setUpdating(false)} />
    </Card>
  );
}
