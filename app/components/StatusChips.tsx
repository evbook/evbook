import type { ReactNode } from "react";
import { AlertTriangle } from "lucide-react";
import type { CarSummaryDto } from "@shared/api-types";
import { cn } from "@/lib/utils";
import { tyrePressure, type Units } from "@/lib/units";
import { TYRE_LABELS, TYRE_STATUS_LABELS, needsAttention } from "@shared/tyres";

/**
 * How much a condition asks of the reader. Most are just facts — locked, sentry
 * on — and stay quiet; an open door or a low tyre is something to go and do
 * something about, and only those take a colour.
 */
type Tone = "quiet" | "info" | "attention" | "fault";

const TONES: Record<Tone, string> = {
  quiet: "bg-foreground/[0.045] text-muted-foreground dark:bg-foreground/[0.07]",
  info: "bg-brand/10 text-brand",
  attention: "bg-warning/15 text-amber-700 dark:text-amber-300",
  fault: "bg-destructive/12 text-destructive",
};

/**
 * The car card's condition strip: only states worth noticing are
 * rendered. Each is a labelled chip rather than a bare icon — a padlock and a
 * shield in grey were a row of glyphs to decode, and a warning triangle on its own
 * said that something was wrong without saying what. The full sentence stays in
 * the tooltip.
 */
export function StatusChips({ summary, units }: { summary: CarSummaryDto; units: Units }) {
  const chips: { key: string; label: string; title: string; tone: Tone; icon: ReactNode }[] = [];
  const add = (key: string, label: string, title: string, tone: Tone, icon: ReactNode) =>
    chips.push({ key, label, title, tone, icon });

  // clean-room: the summary's condition chips are added here, before the tyre chip.

  // The same verdict the Health page's tyre tile and the nav dot give, from
  // the same function: a chip that called a tyre low by its own rule would
  // sooner or later disagree with the page it points to.
  const warnTyres = summary.tyres.filter((tyre) => needsAttention(tyre.status));
  if (warnTyres.length > 0) {
    const serious = warnTyres.some((tyre) => tyre.status === "very-low" || tyre.status === "fault");
    const label = warnTyres.every((tyre) => tyre.status === "high")
      ? "High tyre"
      : warnTyres.every((tyre) => tyre.status === "fault")
        ? "Tyre sensor"
        : "Low tyre";
    add(
      "tpms",
      label,
      `Tyre pressure — ${warnTyres
        .map(
          (tyre) =>
            `${TYRE_LABELS[tyre.corner]}: ${TYRE_STATUS_LABELS[tyre.status].toLowerCase()}${
              tyre.pressureBar != null ? ` (${tyrePressure(tyre.pressureBar, units)})` : ""
            }`,
        )
        .join(", ")}`,
      serious ? "fault" : "attention",
      <AlertTriangle />,
    );
  }
  // clean-room: the chips that follow the tyre chip are added here.

  if (chips.length === 0) return null;

  return (
    <ul className="flex flex-wrap items-center gap-1.5" aria-label="Car condition">
      {chips.map(({ key, label, title, tone, icon }) => (
        <li
          key={key}
          title={title}
          className={cn(
            "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium [&_svg]:size-3.5",
            TONES[tone],
          )}
        >
          {icon}
          {label}
        </li>
      ))}
    </ul>
  );
}
