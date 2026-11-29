import { z } from "zod";

/**
 * A number from a query parameter, narrowed by `inner` (`z.number().int()`,
 * say). `z.coerce.number()` alone reads an empty value as 0, so `?carId=`
 * quietly meant car 0 and `?to=` the epoch; here an empty value is refused
 * like any other non-number.
 */
export function queryNumber<T extends z.ZodType<number, number>>(inner: T) {
  return z.string().trim().min(1, "expected a number").pipe(z.coerce.number()).pipe(inner);
}
