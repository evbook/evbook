import { Link } from "react-router";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

export function ImportHistoryCard() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Import history</CardTitle>
        <CardDescription>
          Bring drives and charges logged by another service into EVBook. The export is replayed through the same logic
          that records a live drive.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Link
          to="/import"
          className="inline-flex h-9 items-center rounded-md border bg-card px-4 text-sm font-medium shadow-card transition-colors hover:border-input hover:bg-muted/60"
        >
          Import an export
        </Link>
      </CardContent>
    </Card>
  );
}
