import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";

/**
 * One setting: what it is, the control, and why you would touch it.
 *
 * Stacked, not label-left-control-right. That row reads well across a whole
 * page, and badly across half of one: a short label and its control end up at
 * opposite ends of a lake of space, and a hint that wraps drags the row's rule
 * down past everything beside it. Stacked, the controls line up down a column,
 * a hint costs the rows next to it nothing, and no rules are needed to tell one
 * setting from the next.
 */
export function Field({
  label,
  hint,
  htmlFor,
  children,
}: {
  label: string;
  hint?: string;
  htmlFor?: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <Label htmlFor={htmlFor} className="mb-2 block">
        {label}
      </Label>
      {children}
      {hint && <p className="mt-1.5 text-xs leading-snug text-muted-foreground">{hint}</p>}
    </div>
  );
}

/**
 * A setting that is only on or off, with the switch leading the label the way a
 * checkbox does — so a column of them can be read down the left edge, and the
 * label stays next to the thing it names.
 */
export function ToggleField({
  label,
  hint,
  id,
  checked,
  onCheckedChange,
  className,
}: {
  label: string;
  hint?: string;
  id: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  className?: string;
}) {
  return (
    <div className={className}>
      <div className="flex items-center gap-3">
        <Switch id={id} checked={checked} onCheckedChange={onCheckedChange} />
        <Label htmlFor={id}>{label}</Label>
      </div>
      {hint && <p className="mt-1.5 text-xs leading-snug text-muted-foreground">{hint}</p>}
    </div>
  );
}

/** Settings across the card rather than down it, once there is room for them. */
export const FIELD_GRID = "grid gap-x-8 gap-y-6";
