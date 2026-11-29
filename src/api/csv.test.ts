import { describe, expect, it } from "bun:test";
import { toCsv } from "./csv";

describe("toCsv", () => {
  it("quotes every value and leaves nulls empty", () => {
    expect(toCsv([{ a: 'say "hi", twice', b: null, c: 3 }])).toBe('a,b,c\n"say ""hi"", twice",,"3"');
  });

  it("defuses text a spreadsheet would run as a formula", () => {
    const csv = toCsv([
      { v: '=HYPERLINK("http://x","click")' },
      { v: "+1+1" },
      { v: "-2+3" },
      { v: "@SUM(A1)" },
      { v: "\t=1" },
    ]);
    expect(csv.split("\n").slice(1)).toEqual([
      `"'=HYPERLINK(""http://x"",""click"")"`,
      `"'+1+1"`,
      `"'-2+3"`,
      `"'@SUM(A1)"`,
      `"'\t=1"`,
    ]);
  });

  it("prints numbers as they are, negative ones and numeric text included", () => {
    expect(toCsv([{ n: -12.5, t: "-7", e: "+3" }])).toBe('n,t,e\n"-12.5","-7","+3"');
  });
});
