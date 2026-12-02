/**
 * A VIN as a maker's API takes it in a path: 17 letters and digits, upper
 * case, without I, O or Q. Null when it is not one, so nothing else can be put
 * into a URL where a VIN goes.
 */
export function normalizeVin(vin: string): string | null {
  const v = vin.trim().toUpperCase();
  return /^[A-HJ-NPR-Z0-9]{17}$/.test(v) ? v : null;
}

/**
 * A maker's message with the VIN taken out, for the log. Its own words help
 * diagnose a car; the VIN in them (often from the URL) identifies the owner.
 * Any case, as a maker may echo it in lower case.
 */
export function redactVin(message: string, vin: string): string {
  if (!vin) return message;
  return message.replace(new RegExp(vin.replace(/[^A-Za-z0-9]/g, ""), "gi"), "…");
}
