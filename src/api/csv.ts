/**
 * Rows to CSV, quoting every value so commas cannot break rows. Columns come
 * from the first row, in its key order; null and undefined print as empty.
 *
 * Text that a spreadsheet would read as a formula — an address from the
 * geocoder, a name from the car — is prefixed with an apostrophe, so opening
 * the export cannot run it. Numbers, including negative ones, print as they are.
 */
export function toCsv(rows: Record<string, unknown>[]): string {
  if (rows.length === 0) return "";
  const columns = Object.keys(rows[0]!);
  const escape = (value: unknown) => {
    if (value === null || value === undefined) return "";
    let text = String(value);
    if (typeof value === "string" && FORMULA_START.test(text) && !Number.isFinite(Number(text))) text = `'${text}`;
    return `"${text.replaceAll('"', '""')}"`;
  };
  return [columns.join(","), ...rows.map((row) => columns.map((c) => escape(row[c])).join(","))].join("\n");
}

/** What makes Excel, Sheets and LibreOffice evaluate a cell. */
const FORMULA_START = /^[=+\-@\t\r]/;
