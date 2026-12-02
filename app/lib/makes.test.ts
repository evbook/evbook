import { describe, expect, it } from "bun:test";
import { MAKES, makeOf } from "./makes";

/**
 * The per-make facts the pages read instead of asking "is this a Tesla?". The
 * firmware link is the one that matters most to get wrong: a Volvo's version
 * string sent to a Tesla release-notes site is a 404 dressed up as a fact.
 */
describe("release notes", () => {
  it("links a Tesla release to its notes", () => {
    expect(makeOf("tesla")?.releaseNotes?.("2026.26.1 e3a6ef2ee0b2")).toBe(
      "https://www.notateslaapp.com/software-updates/version/2026.26.1/release-notes",
    );
  });

  it("links nothing for a make without release notes, even for a Tesla-shaped version", () => {
    for (const make of MAKES.filter((m) => m.id !== "tesla")) {
      expect(make.releaseNotes?.("2026.26.1")).toBeUndefined();
    }
    expect(makeOf("bmw")?.releaseNotes?.("2026.26.1")).toBeUndefined();
  });
});

describe("where an account is looked after", () => {
  it("keeps a Tesla account, nothing but tokens, on its Settings row", () => {
    expect(makeOf("tesla")?.manage).toBe("row");
  });

  it("sends every make with a connection of its own to its connect page", () => {
    for (const id of ["volvo", "skoda", "pleos"]) expect(makeOf(id)?.manage).toBe("connect");
  });
});
