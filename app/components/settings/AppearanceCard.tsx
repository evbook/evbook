import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ThemeSwitcher } from "@/components/ThemeSwitcher";
import { Field } from "./fields";

/**
 * Light, dark, or following the OS. A card of its own rather than a seventh General
 * field because it is not one of the instance's settings: it is kept in this browser,
 * so a phone in dark mode and a desk monitor in light can each have their way.
 */
export function AppearanceCard() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Appearance</CardTitle>
        <CardDescription>
          Saved on this device. System follows your operating system's light or dark mode.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Field label="Theme">
          <ThemeSwitcher />
        </Field>
      </CardContent>
    </Card>
  );
}
