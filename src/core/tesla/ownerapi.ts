/** Client for Tesla's Owner API. */

/** One car on a Tesla account, as discovery stores it (`cars.eid`, `cars.vid`, `cars.vin`, `cars.name`). */
export interface AccountVehicle {
  id: number;
  vehicle_id: number;
  vin: string;
  display_name?: string | null;
}

export type ApiOutcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

export class OwnerApi {
  constructor(readonly baseUrl: string) {}

  /** The cars on the account behind `accessToken`. */
  listVehicles(_accessToken: string): Promise<ApiOutcome<AccountVehicle[]>> {
    throw new Error("clean-room: not implemented");
  }
}
