import { ActionFailed } from "@/components/LoadFailed";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router";
import type { AccountDto } from "@shared/api-types";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { MakeMark } from "@/components/MakeMark";
import { accountTitle, makeOf } from "@/lib/makes";

/** What an account is doing, and how loudly to say it. */
function accountState(account: AccountDto): { text: string; variant: "success" | "secondary" | "destructive" } {
  if (account.signedIn) return { text: "Connected", variant: "success" };
  if (account.pending) return { text: "Not finished", variant: "secondary" };
  return { text: "Signed out", variant: "destructive" };
}

/**
 * One account, whatever make it is: what it is, whether it is reading, how many
 * cars came through it, and the one or two things there are to do about it —
 * here, or on its connect page, as its make says (`Make.manage`).
 */
function AccountRow({ account }: { account: AccountDto }) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const make = makeOf(account.provider);
  const state = accountState(account);
  // The original account (the first Tesla one, from before there could be several)
  // is signed out and kept; a further one is forgotten.
  const original = account.name === "default";
  const drop = useMutation({
    mutationFn: () =>
      original
        ? api("/api/v1/auth/tesla", { method: "DELETE" })
        : api(`/api/v1/accounts/${encodeURIComponent(account.name)}`, { method: "DELETE" }),
    onSuccess: () => {
      setConfirming(false);
      void queryClient.invalidateQueries({ queryKey: ["accounts"] });
      void queryClient.invalidateQueries({ queryKey: ["session"] });
    },
  });
  const link = (to: string, label: string, primary: boolean) => (
    <Link to={to} className={cn(buttonVariants({ size: "sm", variant: primary ? "default" : "outline" }))}>
      {label}
    </Link>
  );

  let actions: ReactNode;
  if (make?.manage !== "row") {
    const to = `/connect/${account.provider}`;
    const again = make?.reconnect ?? "Sign in again";
    actions = account.signedIn ? link(to, "Manage", false) : link(to, account.pending ? "Finish setup" : again, true);
  } else if (confirming) {
    actions = (
      <>
        <Button variant="destructive" size="sm" disabled={drop.isPending} onClick={() => drop.mutate()}>
          {account.signedIn ? "Yes, disconnect" : "Yes, remove"}
        </Button>
        <Button variant="ghost" size="sm" onClick={() => setConfirming(false)}>
          Cancel
        </Button>
      </>
    );
  } else if (account.signedIn) {
    actions = (
      <Button variant="outline" size="sm" onClick={() => setConfirming(true)}>
        Disconnect
      </Button>
    );
  } else {
    actions = (
      <>
        {link(`/connect/${account.provider}?account=${encodeURIComponent(account.name)}`, "Sign in again", true)}
        {!original && (
          <Button variant="ghost" size="sm" onClick={() => setConfirming(true)}>
            Remove
          </Button>
        )}
      </>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3">
      {make && <MakeMark make={make} />}
      <div className="min-w-0 flex-1 basis-48">
        <p className="flex flex-wrap items-center gap-2 font-medium">
          {accountTitle(account)}
          {make?.beta && <Badge variant="secondary">Beta</Badge>}
          <Badge variant={state.variant}>{state.text}</Badge>
        </p>
        <p className="text-sm text-muted-foreground">
          {account.label && make ? `${make.account} · ` : ""}
          {account.cars === 0 ? "No cars yet" : `${account.cars} car${account.cars === 1 ? "" : "s"}`}
        </p>
        <ActionFailed mutation={drop} what="disconnect the account" />
        {account.lastError && <p className="text-sm text-destructive">{account.lastError}</p>}
      </div>
      <div className="flex flex-wrap items-center gap-2">{actions}</div>
    </div>
  );
}

/**
 * Every account the instance reads cars through, of every make, and the way to
 * add another. One list rather than a card per make: the question on this page
 * is "what is connected", and with six makes six cards would mostly be empty.
 */
export function AccountsCard() {
  const { hash } = useLocation();
  const accounts = useQuery({ queryKey: ["accounts"], queryFn: () => api<AccountDto[]>("/api/v1/accounts") });
  // The original Tesla account always exists on the server; it is only an
  // account to the owner once it has been used.
  const shown = (accounts.data ?? []).filter((a) => a.name !== "default" || a.signedIn || a.cars > 0);
  // Arriving from a notice or the add-a-car page: this card is the destination.
  useEffect(() => {
    if (hash === "#accounts") document.getElementById("accounts")?.scrollIntoView({ block: "start" });
  }, [hash, accounts.isSuccess]);
  return (
    <Card id="accounts" className="scroll-mt-20">
      <CardHeader>
        <CardTitle>Car accounts</CardTitle>
        <CardDescription>
          The makers&apos; accounts EVBook reads your cars through. Disconnecting one clears its stored sign-in and
          stops logging its cars. Your history is kept.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {accounts.isLoading && <Skeleton className="h-14" />}
        {accounts.isError && <p className="text-sm text-muted-foreground">Could not load the accounts.</p>}
        <div className="divide-y">
          {shown.map((account) => (
            <AccountRow key={account.name} account={account} />
          ))}
        </div>
        <Link to="/connect" className={cn(buttonVariants({ variant: "outline", size: "sm" }), "mt-3")}>
          <Plus aria-hidden="true" /> Add a car
        </Link>
      </CardContent>
    </Card>
  );
}
