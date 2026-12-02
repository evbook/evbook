/**
 * A JSON request body that is an object, or `{}` when it is anything else:
 * unparseable, `null`, an array or a bare value. For the routes that read
 * fields by hand rather than through a zod schema — reading a field off `null`
 * would throw and answer 500 instead of the route's own 400. The fields are
 * still unknown: check each one's type before using it.
 */
export async function jsonObject(req: { json(): Promise<unknown> }): Promise<Record<string, unknown>> {
  const body: unknown = await req.json().catch(() => null);
  return typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

/** A field that is a string, else undefined. */
export function stringField(body: Record<string, unknown>, name: string): string | undefined {
  const value = body[name];
  return typeof value === "string" ? value : undefined;
}
