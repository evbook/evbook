import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { GlobalSettingsDto, SessionInfo } from "@shared/api-types";
import { api, ApiRequestError } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ToggleField } from "./fields";

/** How the documents switch reads for each kind of bucket a deployment can have. */
const BUCKET_COPY = {
  r2: {
    label: "Keep documents in R2",
    on: "New uploads go to this deployment's R2 bucket.",
  },
  files: {
    label: "Keep documents as files",
    on: "New uploads are saved as plain files under BLOBS_DIR on the server.",
  },
} as const;

/**
 * Optional parts of the instance: where the glovebox keeps its files, and the
 * MCP server (docs/mcp.md), which the demo has no owner to switch.
 *
 * Where the glovebox keeps its files: The database is the default because it needs nothing set up — R2 needs
 * a payment method on the Cloudflare account before it can be enabled, even
 * for its free tier — so turning R2 on starts with how to get it, when the
 * deployment does not have it yet.
 */
export function FeaturesCard({ settings }: { settings: GlobalSettingsDto }) {
  const queryClient = useQueryClient();
  const [showR2Steps, setShowR2Steps] = useState(false);
  const demo = queryClient.getQueryData<SessionInfo>(["session"])?.demo === true;
  const save = useMutation({
    mutationFn: (patch: Partial<GlobalSettingsDto>) =>
      api<GlobalSettingsDto>("/api/v1/settings", { method: "PUT", body: JSON.stringify(patch) }),
    onSuccess: (updated, patch) => {
      queryClient.setQueryData(["settings"], updated);
      // The session says whether the consent page exists.
      if (patch.mcp !== undefined) void queryClient.invalidateQueries({ queryKey: ["session"] });
    },
  });

  const bucket = settings.documentBucket;
  const copy = BUCKET_COPY[bucket ?? "r2"];
  const inBucket = settings.documentStorage === "bucket" && bucket !== null;

  const toggle = (on: boolean) => {
    if (on && !bucket) {
      setShowR2Steps(true);
      return;
    }
    save.mutate({ documentStorage: on ? "bucket" : "database" });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Features</CardTitle>
        <CardDescription>Optional parts of EVBook. Changes save immediately.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <ToggleField
          id="document-storage"
          label={copy.label}
          checked={inBucket}
          onCheckedChange={toggle}
          hint={
            (inBucket ? copy.on : "New uploads are stored in the database — nothing to set up.") +
            " Documents already uploaded stay where they are and keep opening."
          }
        />
        {!demo && (
          <ToggleField
            id="mcp"
            label="MCP server for AI assistants"
            checked={settings.mcp}
            onCheckedChange={(on) => save.mutate({ mcp: on })}
            hint={
              settings.mcp
                ? "Claude, ChatGPT, Cursor and other assistants can connect at /mcp once you sign in and approve them (see Connected apps below). They can only read. Turning this off cuts every app off at once; turning it back on restores them."
                : "Lets AI assistants such as Claude, ChatGPT or Cursor read your logbook, each after you sign in and approve it. While off, /mcp and its sign-in pages do not exist."
            }
          />
        )}
        {save.error && (
          <p className="text-sm text-destructive">
            {save.error instanceof ApiRequestError ? save.error.message : "Could not save the setting."}
          </p>
        )}
        {showR2Steps && !bucket && (
          <div className="rounded-md border bg-muted/40 p-4 text-sm leading-relaxed">
            <p className="font-medium">This deployment is not connected to R2 yet.</p>
            <ol className="mt-2 list-decimal space-y-1.5 pl-5">
              <li>
                In the{" "}
                <a
                  className="underline underline-offset-2"
                  href="https://dash.cloudflare.com/?to=/:account/r2/overview"
                  target="_blank"
                  rel="noreferrer"
                >
                  Cloudflare dashboard
                </a>
                , open <span className="font-medium">R2 Object Storage</span> and enable it. Cloudflare asks for a
                payment method first; the free tier (10 GB) covers a glovebox at no cost.
              </li>
              <li>
                Deploy EVBook again — <Cmd>bun run deploy</Cmd>, or run your fork's deploy workflow. The deploy notices
                R2 and creates the <Cmd>evbook-documents</Cmd> bucket.
              </li>
              <li>Come back here and turn this on.</li>
            </ol>
            <Button variant="outline" size="sm" className="mt-3" onClick={() => setShowR2Steps(false)}>
              Got it
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/** Something to type, set off from the sentence it sits in. */
function Cmd({ children }: { children: string }) {
  return <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs whitespace-nowrap">{children}</code>;
}
