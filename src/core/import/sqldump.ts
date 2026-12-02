/**
 * Streaming reader for the data in a PostgreSQL plain-text dump (`pg_dump`
 * without `-F`, optionally gzipped).
 *
 * Such a dump is DDL followed by one block per table:
 *
 *   COPY public.samples (id, taken_at, lat, …) FROM stdin;
 *   1\t2021-03-04 08:00:00\t\N\t…
 *   \.
 *
 * Fields are tab-separated in COPY's text format: `\N` is NULL and backslash
 * sequences stand for control characters and raw bytes. Columns are always read
 * by name from each block's own header.
 *
 * Portable: no Node APIs, so the browser runs it for detection.
 */

export interface TableHeader {
  /** Table name without schema, lower-cased. */
  table: string;
  /** Column names, lower-cased, in the order the rows carry them. */
  columns: string[];
}

export type DumpEvent =
  | { kind: "table"; header: TableHeader }
  | { kind: "row"; header: TableHeader; fields: (string | null)[] }
  | { kind: "end"; header: TableHeader };

const COPY_LINE = /^COPY\s+(.+?)\s*\((.*)\)\s+FROM\s+stdin;$/;

/** Parses a `COPY name (columns) FROM stdin;` line; null for anything else. */
export function parseTableHeader(line: string): TableHeader | null {
  const match = COPY_LINE.exec(line);
  if (!match) return null;
  const name = splitNames(match[1]!, ".");
  const table = name[name.length - 1];
  if (!table) return null;
  return { table: table.toLowerCase(), columns: splitNames(match[2]!, ",").map((column) => column.toLowerCase()) };
}

/** Splits identifiers on `separator`, honouring `"quoted ""names"""`. */
function splitNames(text: string, separator: string): string[] {
  const names: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (char === '"') {
      if (quoted && text[i + 1] === '"') {
        current += '"';
        i++;
      } else quoted = !quoted;
    } else if (char === separator && !quoted) {
      names.push(current.trim());
      current = "";
    } else current += char;
  }
  names.push(current.trim());
  return names.filter((name) => name.length > 0);
}

const ESCAPES: Record<string, string> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };

/** Decodes one COPY text field; `\N` is NULL. */
export function decodeField(raw: string): string | null {
  if (raw === "\\N") return null;
  if (!raw.includes("\\")) return raw;
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  const push = (text: string) => bytes.push(...encoder.encode(text));
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i]!;
    if (char !== "\\" || i + 1 === raw.length) {
      push(char);
      continue;
    }
    const next = raw[++i]!;
    const octal = /^[0-7]{1,3}/.exec(raw.slice(i, i + 3));
    const hex = next === "x" ? /^[0-9a-fA-F]{1,2}/.exec(raw.slice(i + 1, i + 3)) : null;
    if (octal) {
      bytes.push(parseInt(octal[0], 8) & 0xff);
      i += octal[0].length - 1;
    } else if (hex) {
      bytes.push(parseInt(hex[0], 16));
      i += hex[0].length;
    } else push(ESCAPES[next] ?? next);
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

export function splitRow(line: string): (string | null)[] {
  return line.split("\t").map(decodeField);
}

/**
 * Every table block in dump order. Rows are decoded only for tables `wants`
 * accepts; the rest are passed over unparsed. Return early to stop reading.
 */
export async function* readDump(
  lines: AsyncIterable<string>,
  wants: (header: TableHeader) => boolean = () => true,
): AsyncIterable<DumpEvent> {
  let header: TableHeader | null = null;
  let wanted = false;
  for await (const line of lines) {
    if (header === null) {
      if (!line.startsWith("COPY ")) continue;
      header = parseTableHeader(line);
      if (header === null) continue;
      wanted = wants(header);
      yield { kind: "table", header };
    } else if (line === "\\.") {
      const ended = header;
      header = null;
      yield { kind: "end", header: ended };
    } else if (wanted) {
      yield { kind: "row", header, fields: splitRow(line) };
    }
  }
}

/**
 * PostgreSQL's text form of `timestamp`/`timestamptz` as epoch ms. A value
 * without an offset is taken as UTC.
 */
export function parseDumpTimestamp(value: string | null | undefined): number | null {
  if (!value) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(\.\d+)?(?:([+-])(\d{2})(?::?(\d{2}))?|Z)?$/.exec(
    value.trim(),
  );
  if (!match) return null;
  const [, y, mo, d, h, mi, s, fraction, sign, offH, offM] = match;
  let at = Date.UTC(+y!, +mo! - 1, +d!, +h!, +mi!, +s!, fraction ? Math.floor(Number(fraction) * 1000) : 0);
  if (sign) at -= (sign === "+" ? 1 : -1) * (Number(offH) * 60 + Number(offM ?? 0)) * 60_000;
  return Number.isFinite(at) ? at : null;
}
