import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { OAuthGrantDto } from "@shared/api-types";
import { api } from "@/lib/api";
import { ActionFailed, LoadFailed } from "@/components/LoadFailed";
import { CopyField } from "@/components/CopyField";
import { DateTime } from "@/components/DateTime";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

/**
 * The AI assistants connected to the MCP server (docs/mcp.md), and the URL to
 * give a new one. Rendered only while the MCP switch in Features is on.
 */
export function ConnectedAppsCard() {
  const queryClient = useQueryClient();
  const grants = useQuery({ queryKey: ["oauth-grants"], queryFn: () => api<OAuthGrantDto[]>("/api/v1/oauth/grants") });
  const revoke = useMutation({
    mutationFn: (id: number) => api(`/api/v1/oauth/grants/${id}`, { method: "DELETE" }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["oauth-grants"] }),
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Connected apps</CardTitle>
        <CardDescription>
          AI assistants that can read your logbook through MCP. Add this URL as a connector or MCP server in Claude,
          ChatGPT, Cursor or another client; it asks you to sign in here and approve it.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <CopyField value={`${window.location.origin}/mcp`} label="Copy the MCP server URL" />
        <LoadFailed queries={[grants]} />
        <ActionFailed mutation={revoke} what="disconnect the app" />
        {grants.isPending ? (
          <Skeleton className="h-12" />
        ) : grants.data?.length === 0 ? (
          <p className="text-sm text-muted-foreground">No app is connected.</p>
        ) : (
          <ul className="divide-y rounded-md border">
            {grants.data?.map((grant) => (
              <li key={grant.id} className="flex items-center gap-3 px-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{grant.name}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {grant.redirectHost} · approved <DateTime at={grant.approvedAt} format="date" /> ·{" "}
                    {grant.lastUsedAt ? (
                      <>
                        last used <DateTime at={grant.lastUsedAt} format="date" />
                      </>
                    ) : (
                      "not used yet"
                    )}
                  </p>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={revoke.isPending}
                  onClick={() => revoke.mutate(grant.id)}
                  aria-label={`Disconnect ${grant.name}`}
                >
                  Disconnect
                </Button>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
