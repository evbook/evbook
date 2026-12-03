import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { OAuthRequestDto } from "@shared/api-types";
import { api, ApiRequestError } from "@/lib/api";
import { AuthFrame } from "@/components/AuthFrame";
import { Button } from "@/components/ui/button";

/**
 * The consent page an AI assistant sends the owner to (`/oauth/authorize`,
 * docs/mcp.md). By the time it renders the owner has signed in with the app's
 * own sign-in screen; here they say whether this app may read the logbook.
 *
 * Every check is the server's (src/api/oauth.ts): this page only shows what
 * GET /api/v1/oauth/request says about the request, and sends Allow or Deny
 * back with the same query for the server to check again.
 *
 * The page's one job beyond that is to make a look-alike app obvious. Anyone
 * can register an app called "Claude", but not one that sends the code to
 * claude.ai: so where the code goes is the largest thing on the page.
 */
export function OAuthAuthorizePage() {
  // The query exactly as the app sent it, read once: the server checks it again on the decision.
  const [query] = useState(() => Object.fromEntries(new URLSearchParams(window.location.search)));
  const [busy, setBusy] = useState<"allow" | "deny" | null>(null);
  const [handedOff, setHandedOff] = useState<{ allow: boolean; host: string } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  const request = useQuery({
    queryKey: ["oauth-request", query],
    queryFn: async () => {
      const answer = await api<OAuthRequestDto>(`/api/v1/oauth/request?${new URLSearchParams(query)}`);
      // A mistake the app made goes back to the app, as OAuth says; nothing to show.
      if (answer.kind === "redirect") window.location.replace(answer.redirect);
      return answer;
    },
    retry: false,
    staleTime: Infinity,
  });

  async function decide(allow: boolean) {
    setBusy(allow ? "allow" : "deny");
    setFailed(null);
    try {
      const { redirect } = await api<{ redirect: string }>("/api/v1/oauth/decision", {
        method: "POST",
        body: JSON.stringify({ query, allow }),
      });
      // A custom scheme (`cursor://…`) hands off to the OS and leaves this tab open.
      if (!redirect.startsWith("http://") && !redirect.startsWith("https://")) {
        const host = request.data?.kind === "consent" ? request.data.client.redirectHost : redirect;
        setHandedOff({ allow, host });
      }
      window.location.assign(redirect);
    } catch (err) {
      setFailed(err instanceof ApiRequestError && err.message ? err.message : "Something went wrong. Try again.");
      setBusy(null);
    }
  }

  if (handedOff) {
    return (
      <AuthFrame
        title={handedOff.allow ? "Sent back to the app" : "Request denied"}
        description={
          handedOff.allow ? `Your browser is opening ${handedOff.host}.` : `Told ${handedOff.host} that you said no.`
        }
      >
        <p className="text-sm text-muted-foreground">You can close this tab once the app opens.</p>
      </AuthFrame>
    );
  }

  if (request.isPending || request.data?.kind === "redirect") {
    return (
      <AuthFrame title="Connect an app">
        <p className="text-sm text-muted-foreground">Checking the request…</p>
      </AuthFrame>
    );
  }

  if (request.isError || !request.data) {
    const message =
      request.error instanceof ApiRequestError && request.error.message
        ? request.error.message
        : "EVBook could not read this request.";
    return (
      <AuthFrame title="Can't connect this app" description={message}>
        <p className="text-sm text-muted-foreground">
          Nothing was shared. Start the connection again from the app; if it keeps failing, the app may not support
          EVBook.
        </p>
      </AuthFrame>
    );
  }

  const { client } = request.data;
  return (
    <AuthFrame
      title={`Connect ${client.name}?`}
      description={
        client.connectedBefore
          ? "This app is already connected. Allowing again gives it a new sign-in."
          : "An app is asking to read your EVBook logbook."
      }
    >
      <div className="space-y-5">
        <div className="space-y-1">
          <p className="text-xs uppercase tracking-wide text-muted-foreground">Sends you back to</p>
          <p className="break-all font-display text-xl font-semibold" data-testid="redirect-host">
            {client.redirectHost}
          </p>
          <p className="text-xs text-muted-foreground">
            {client.verifiedBy
              ? `Its name is published by ${client.verifiedBy}.`
              : "The app named itself. If you did not just start connecting it, deny."}
          </p>
        </div>

        <div className="space-y-2 text-sm">
          <p className="font-medium">It will be able to read</p>
          <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
            <li>your cars and their current state</li>
            <li>drives, charging sessions, trips and their costs</li>
            <li>statistics, and the names of your places</li>
          </ul>
          <p className="text-muted-foreground">
            Not your GPS tracks or coordinates, not your documents, and it cannot change anything. You can disconnect it
            in Settings at any time.
          </p>
        </div>

        {failed && (
          <p role="alert" className="text-sm text-destructive">
            {failed}
          </p>
        )}

        <div className="flex gap-3">
          <Button variant="outline" className="flex-1" disabled={busy !== null} onClick={() => void decide(false)}>
            {busy === "deny" ? "Denying…" : "Deny"}
          </Button>
          <Button className="flex-1" disabled={busy !== null} onClick={() => void decide(true)}>
            {busy === "allow" ? "Connecting…" : "Allow"}
          </Button>
        </div>
      </div>
    </AuthFrame>
  );
}
