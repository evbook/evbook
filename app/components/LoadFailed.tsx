import { Button } from "@/components/ui/button";
import { ApiRequestError } from "@/lib/api";

interface Failable {
  isError: boolean;
  refetch: () => unknown;
}

/**
 * One line at the top of a page when any of its requests failed. Without it a
 * failed request looked exactly like an empty history — "No drives logged
 * yet", "0 km" — which is the one thing it is not.
 */
export function LoadFailed({ queries }: { queries: Failable[] }) {
  const failed = queries.filter((query) => query.isError);
  if (failed.length === 0) return null;
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-3 rounded-md border border-destructive/40 bg-destructive/5 px-4 py-3 text-sm"
    >
      <span>Part of this page could not be loaded, so what it shows may be incomplete.</span>
      <Button variant="outline" size="sm" onClick={() => failed.forEach((query) => void query.refetch())}>
        Try again
      </Button>
    </div>
  );
}

/**
 * Under a control whose change did not go through. Without it a failed save
 * looked saved until the page was next opened.
 */
export function ActionFailed({ mutation, what }: { mutation: { isError: boolean; error: unknown }; what: string }) {
  if (!mutation.isError) return null;
  const detail =
    mutation.error instanceof ApiRequestError && mutation.error.message ? ` ${mutation.error.message}` : "";
  return (
    <p role="alert" className="text-sm text-destructive">
      Could not {what}.{detail}
    </p>
  );
}
