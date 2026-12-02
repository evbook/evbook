import type { Provider } from "@shared/api-types";
import type { AppEnv } from "../platform/env";

/**
 * A car's logging switch as an account comes and goes, the same for every
 * make. Disconnecting an account switches its cars' logging off, so nothing
 * keeps waking every few minutes for a car that can no longer be read;
 * connecting it again is asking for them back, so it switches them on and
 * polls them at once. Signing in over a live session, or listing the cars
 * again (`POST /cars/discover`, `POST /volvo/vehicles`), is not connecting: a
 * car the owner switched off stays off.
 */

/** Switches these VINs' cars on, giving each a settings row if it has none, and polls them now. */
export async function switchOn(env: AppEnv, vins: readonly string[]): Promise<void> {
  if (vins.length === 0) return;
  await env.DB.batch(
    vins.flatMap((vin) => [
      env.DB.prepare("INSERT OR IGNORE INTO car_settings (car_id) SELECT id FROM cars WHERE vin = ?").bind(vin),
      env.DB.prepare("UPDATE car_settings SET enabled = 1 WHERE car_id = (SELECT id FROM cars WHERE vin = ?)").bind(
        vin,
      ),
    ]),
  );
  const cars = await env.DB.prepare(`SELECT id FROM cars WHERE vin IN (${vins.map(() => "?").join(", ")})`)
    .bind(...vins)
    .all<{ id: number }>();
  for (const car of cars.results) await env.actors.vehicle(car.id).restartPolling(car.id);
}

/** Switches the account's cars off and takes them off both clocks. Their history stays. */
export async function switchOff(env: AppEnv, provider: Provider, account: string): Promise<void> {
  const cars = await env.DB.prepare("SELECT id FROM cars WHERE account = ? AND provider = ?")
    .bind(account, provider)
    .all<{ id: number }>();
  await env.DB.prepare(
    "UPDATE car_settings SET enabled = 0 WHERE car_id IN (SELECT id FROM cars WHERE account = ? AND provider = ?)",
  )
    .bind(account, provider)
    .run();
  for (const car of cars.results) await env.actors.vehicle(car.id).stop(car.id);
}
