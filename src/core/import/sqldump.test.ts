import { describe, expect, it } from "bun:test";
import { decodeField, parseDumpTimestamp, parseTableHeader, readDump, splitRow } from "./sqldump";

async function* from(lines: string[]): AsyncIterable<string> {
  yield* lines;
}

describe("COPY headers", () => {
  it("reads the table and its columns, lower-cased and unquoted", () => {
    expect(parseTableHeader('COPY public."Samples" (id, "Taken At", lat) FROM stdin;')).toEqual({
      table: "samples",
      columns: ["id", "taken at", "lat"],
    });
    expect(parseTableHeader("COPY readings (id) FROM stdin;")?.table).toBe("readings");
    expect(parseTableHeader("COPY x TO stdout;")).toBeNull();
    expect(parseTableHeader("-- COPY public.x (id) FROM stdin;")).toBeNull();
  });
});

describe("COPY fields", () => {
  it("decodes NULL, escapes and raw bytes", () => {
    expect(decodeField("\\N")).toBeNull();
    expect(decodeField("plain")).toBe("plain");
    expect(decodeField("a\\tb\\nc\\\\d")).toBe("a\tb\nc\\d");
    expect(decodeField("caf\\303\\251")).toBe("café");
    expect(decodeField("\\xc3\\xa9")).toBe("é");
    expect(splitRow("1\t\\N\tx")).toEqual(["1", null, "x"]);
  });
});

describe("reading a dump", () => {
  it("yields each table, and rows only for the tables wanted", async () => {
    const events: string[] = [];
    const dump = from([
      "CREATE TABLE a (id int);",
      "COPY public.a (id) FROM stdin;",
      "1",
      "\\.",
      "COPY public.b (id, v) FROM stdin;",
      "2\tx",
      "\\.",
      "SELECT pg_catalog.setval('a_id_seq', 1, true);",
    ]);
    for await (const event of readDump(dump, (header) => header.table === "b")) {
      events.push(
        event.kind === "row"
          ? `row ${event.header.table} ${event.fields.join(",")}`
          : `${event.kind} ${event.header.table}`,
      );
    }
    expect(events).toEqual(["table a", "end a", "table b", "row b 2,x", "end b"]);
  });
});

describe("timestamps", () => {
  it("reads PostgreSQL's text form, UTC unless it carries an offset", () => {
    expect(parseDumpTimestamp("2025-03-04 08:00:00")).toBe(Date.UTC(2025, 2, 4, 8));
    expect(parseDumpTimestamp("2025-03-04 08:00:00.123456")).toBe(Date.UTC(2025, 2, 4, 8, 0, 0, 123));
    expect(parseDumpTimestamp("2025-03-04 10:00:00+02")).toBe(Date.UTC(2025, 2, 4, 8));
    expect(parseDumpTimestamp("2025-03-04 02:30:00-05:30")).toBe(Date.UTC(2025, 2, 4, 8));
    expect(parseDumpTimestamp("yesterday")).toBeNull();
    expect(parseDumpTimestamp(null)).toBeNull();
  });
});
