/**
 * The quiet ways into Places that sit on other pages: a small link beside a spot
 * that is not a place yet, and a line under a cost that nobody priced.
 *
 * Both are annotations, not data — muted until hovered — so a table full of them
 * still reads as the table it was. See `@/lib/placeLinks` for where they go.
 */
import type { ReactNode } from "react";
import { Link } from "react-router";
import { MapPin, Plus } from "lucide-react";
import { newPlaceHref } from "@/lib/placeLinks";
import { cn } from "@/lib/utils";

const QUIET =
  "inline-flex items-center gap-1 whitespace-nowrap text-xs font-normal text-muted-foreground hover:text-foreground hover:underline [&_svg]:size-3";

/** "+ Name this place", opening the new-geofence form on the spot. Nothing without a position. */
export function AddPlaceLink({
  latitude,
  longitude,
  name,
  children = "Name this place",
  className,
}: {
  latitude: number | null | undefined;
  longitude: number | null | undefined;
  name?: string | null;
  children?: ReactNode;
  className?: string;
}) {
  const href = newPlaceHref({ latitude, longitude, name });
  if (!href) return null;
  return (
    <Link
      to={href}
      title={name ? `Make ${name} a place: name it and set what electricity costs there` : "Make this spot a place"}
      className={cn(QUIET, className)}
    >
      <Plus aria-hidden="true" />
      {children}
    </Link>
  );
}

/** A link to somewhere in Places, in the same quiet style, with a pin rather than a plus. */
export function PlacesLink({ to, children, className }: { to: string; children: ReactNode; className?: string }) {
  return (
    <Link to={to} className={cn(QUIET, className)}>
      <MapPin aria-hidden="true" />
      {children}
    </Link>
  );
}
