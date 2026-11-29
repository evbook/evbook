import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, spyOn } from "bun:test";
import { openBundle } from "./fs-bundle";

describe("reading an export from disk", () => {
  it("never allocates more than the file holds, whatever the zip claims", async () => {
    // Nothing but an end-of-central-directory record claiming a 4 GB directory.
    const eocd = new Uint8Array(22);
    const view = new DataView(eocd.buffer);
    view.setUint32(0, 0x06054b50, true);
    view.setUint16(10, 1, true);
    view.setUint32(12, 0xfffffff0, true);
    const directory = mkdtempSync(join(tmpdir(), "evbook-fs-bundle-"));
    const path = join(directory, "export.zip");
    writeFileSync(path, eocd);

    const allocations = spyOn(Buffer, "allocUnsafe");
    try {
      const opened = await openBundle(path);
      await opened.bundle.entries().catch(() => []);
      await opened.close();
      const largest = Math.max(...allocations.mock.calls.map(([size]) => size));
      expect(largest).toBeLessThanOrEqual(eocd.length);
    } finally {
      allocations.mockRestore();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
