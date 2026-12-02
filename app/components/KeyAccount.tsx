import { ActionFailed } from "@/components/LoadFailed";
import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/button";

/**
 * What a make connected by a key (a Škoda, a Pleos make) shares on its connect
 * page: the queries a change to one of its keys touches, and the buttons under
 * each key. The forms around them stay each make's own: what a key is made of,
 * and what a replaced one brings back, differ.
 */

/**
 * Everything that reads a key's accounts, asked again after one is added,
 * replaced or removed. Settles once the session has its answer: a first car's
 * page navigates on, and before the session knows an account is connected the
 * app would show the first-run make picker for a moment.
 */
export function useKeyAccountsRefresh(queryKey: string): () => Promise<void> {
  const queryClient = useQueryClient();
  return async () => {
    void queryClient.invalidateQueries({ queryKey: [queryKey] });
    void queryClient.invalidateQueries({ queryKey: ["accounts"] });
    void queryClient.invalidateQueries({ queryKey: ["cars"] });
    await queryClient.invalidateQueries({ queryKey: ["session"] });
  };
}

/**
 * Replace the key, or remove the account behind it after a confirmation that
 * says what is lost. The buttons step aside while the key's replace form is
 * open, which the row renders just before this; the confirmation note stays.
 */
export function KeyActions({
  account,
  replacing,
  urgent,
  onReplace,
  onRemoved,
  removeNote,
}: {
  account: string;
  replacing: boolean;
  /** The key needs replacing (refused, or about to lapse): the button leads. */
  urgent: boolean;
  onReplace: () => void;
  onRemoved: () => void;
  removeNote: string;
}) {
  const [confirmRemove, setConfirmRemove] = useState(false);
  const remove = useMutation({
    mutationFn: () => api(`/api/v1/accounts/${encodeURIComponent(account)}`, { method: "DELETE" }),
    onSuccess: onRemoved,
  });
  return (
    <>
      {!replacing && (
        <div className="flex flex-wrap gap-2">
          <Button variant={urgent ? "default" : "outline"} size="sm" onClick={onReplace}>
            Replace key
          </Button>
          {confirmRemove ? (
            <>
              <Button variant="destructive" size="sm" disabled={remove.isPending} onClick={() => remove.mutate()}>
                Yes, remove
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setConfirmRemove(false)}>
                Keep
              </Button>
            </>
          ) : (
            <Button variant="ghost" size="sm" onClick={() => setConfirmRemove(true)}>
              Remove
            </Button>
          )}
        </div>
      )}
      {confirmRemove && <p className="text-xs text-muted-foreground">{removeNote}</p>}
      <ActionFailed mutation={remove} what="remove the account" />
    </>
  );
}
