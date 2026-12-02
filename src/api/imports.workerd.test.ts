import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { authed, getJson, login } from "../../test/http";
import { tessieZip } from "../../test/tessie-export";
import { BACKUP_VIN_2, pgBackup } from "../../test/pg-backup";
import type { ImportJobDto, ImportRecordDto, ImportSourceDto } from "@shared/api-types";

/** HTTP surface of an import: what this build reads, upload, progress, cancel. */

let cookie: string;

beforeEach(async () => {
  cookie = await login();
  await env.IMPORT_DO.getByName("default").cancel();
  for (const table of [
    "charges",
    "charging_processes",
    "positions",
    "drives",
    "states",
    "updates",
    "imports",
    "cars",
  ]) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
});

/** Uploads the fixture export. Tessie names the download after the VIN. */
async function upload(query = "?filename=LRW3F7EB9MC123456.zip"): Promise<Response> {
  return authed(cookie, `/api/v1/imports${query}`, {
    method: "POST",
    headers: { "content-type": "application/zip" },
    body: (await tessieZip()) as unknown as BodyInit,
  });
}

describe("import routes", () => {
  it("lists the sources this build can read", async () => {
    const sources = await getJson<ImportSourceDto[]>(cookie, "/api/v1/imports/sources");
    expect(sources.map((source) => source.id)).toContain("tessie");
    expect(sources[0]!.howToExport).toBeTruthy();
  });

  it("requires a session", async () => {
    const res = await SELF.fetch("https://x/api/v1/imports/current");
    expect(res.status).toBe(401);
    const post = await SELF.fetch("https://x/api/v1/imports", { method: "POST", body: "x" });
    expect(post.status).toBe(401);
  });

  it("accepts an export and starts an import", async () => {
    const res = await upload("?filename=LRW3F7EB9MC123456.zip&name=Bro");
    expect(res.status).toBe(202);

    const job = (await res.json()) as ImportJobDto;
    expect(job).toMatchObject({ source: "tessie", vin: "LRW3F7EB9MC123456", phase: "importing" });
    expect(job.carId).toBeGreaterThan(0);
    // The period is known up front, so the UI can show a percentage.
    expect(job.firstAt).toBeGreaterThan(0);
    expect(job.lastAt).toBeGreaterThan(job.firstAt!);

    const current = await getJson<ImportJobDto>(cookie, "/api/v1/imports/current");
    expect(current.id).toBe(job.id);
  });

  it("refuses a second import while one is running", async () => {
    expect((await upload()).status).toBe(202);
    const second = await upload();
    expect(second.status).toBe(409);
    expect(((await second.json()) as { error: string }).error).toBe("import_in_progress");
  });

  it("reports what it cannot identify instead of guessing", async () => {
    const res = await authed(cookie, "/api/v1/imports?filename=mystery.zip", {
      method: "POST",
      headers: { "content-type": "application/zip" },
      body: "not a zip at all",
    });
    expect(res.status).toBe(422);
    const job = (await res.json()) as ImportJobDto;
    expect(job.phase).toBe("failed");
    expect(job.error).toMatch(/not a zip file/);
  });

  it("asks which car when the upload carries no VIN and there is none on record", async () => {
    const res = await upload("?filename=export.zip");
    expect(res.status).toBe(422);
    const job = (await res.json()) as ImportJobDto;
    expect(job.error).toMatch(/no car to import into/);
  });

  it("rejects an empty body", async () => {
    const res = await authed(cookie, "/api/v1/imports", { method: "POST", body: "" });
    expect(res.status).toBe(400);
  });

  it("throws away an upload that failed, rather than keep bytes nothing can resume", async () => {
    // A first part, then a second that arrives empty: the upload is dead, and
    // it never got as far as choosing a car, so there is nothing to resume.
    const first = await authed(cookie, "/api/v1/imports?more=true&filename=part.zip", {
      method: "POST",
      body: new Uint8Array([1, 2, 3]),
    });
    expect(first.status).toBe(202);
    const empty = new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
    const second = await authed(cookie, "/api/v1/imports/current/parts?offset=3", {
      method: "POST",
      body: empty,
      duplex: "half",
    } as RequestInit);
    expect(second.status).toBe(400);
    expect(await getJson<ImportJobDto | null>(cookie, "/api/v1/imports/current")).toBeNull();
  });

  it("rejects an import id that is not a number", async () => {
    expect((await authed(cookie, "/api/v1/imports/history/abc", { method: "DELETE" })).status).toBe(400);
  });

  it("cancels a running import", async () => {
    expect((await upload()).status).toBe(202);
    const cancelled = await authed(cookie, "/api/v1/imports/current", { method: "DELETE" });
    expect(cancelled.status).toBe(204);
    const current = await getJson<ImportJobDto>(cookie, "/api/v1/imports/current");
    expect(current.phase).toBe("cancelled");
    // A cancelled import does not block the next one.
    expect((await upload()).status).toBe(202);
  });

  it("resumes a stopped import", async () => {
    expect((await upload()).status).toBe(202);
    await authed(cookie, "/api/v1/imports/current", { method: "DELETE" });

    const resumed = await authed(cookie, "/api/v1/imports/current/resume", { method: "POST" });
    expect(resumed.status).toBe(202);
    expect(((await resumed.json()) as ImportJobDto).phase).toBe("importing");
  });

  it("refuses to resume when there is nothing to resume", async () => {
    await env.IMPORT_DO.getByName("default").discard();
    const res = await authed(cookie, "/api/v1/imports/current/resume", { method: "POST" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("not_resumable");
  });

  it("discards a stopped import when asked", async () => {
    expect((await upload()).status).toBe(202);
    const discarded = await authed(cookie, "/api/v1/imports/current?discard=true", { method: "DELETE" });
    expect(discarded.status).toBe(204);
    expect(await getJson<ImportJobDto | null>(cookie, "/api/v1/imports/current")).toBeNull();
  });

  it("has nothing to report before the first import", async () => {
    await env.IMPORT_DO.getByName("default").cancel();
    const res = await authed(cookie, "/api/v1/imports/current", { method: "DELETE" });
    expect(res.status).toBe(204);
  });

  it("takes a gzipped database backup, for the car asked for", async () => {
    const gz = new Uint8Array(
      await new Response(new Blob([pgBackup()]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer(),
    );
    const res = await authed(cookie, `/api/v1/imports?filename=backup.sql.gz&vin=${BACKUP_VIN_2}`, {
      method: "POST",
      body: gz as unknown as BodyInit,
    });
    expect(res.status).toBe(202);
    expect((await res.json()) as ImportJobDto).toMatchObject({
      source: "pg-backup",
      vin: BACKUP_VIN_2,
      phase: "importing",
    });
  });

  it("says a file of another kind is not an export, whatever its name", async () => {
    const res = await authed(cookie, "/api/v1/imports?filename=notes.txt", { method: "POST", body: "just text" });
    expect(res.status).toBe(422);
    expect(((await res.json()) as ImportJobDto).error).toMatch(/could not tell which service/);
  });

  it("takes a big file in parts, and checks each part follows the last", async () => {
    const bytes = await tessieZip();
    const half = Math.floor(bytes.length / 2);
    const first = await authed(cookie, "/api/v1/imports?filename=LRW3F7EB9MC123456.zip&more=true", {
      method: "POST",
      body: bytes.subarray(0, half) as unknown as BodyInit,
    });
    expect(first.status).toBe(202);
    expect(((await first.json()) as ImportJobDto).phase).toBe("uploading");

    const misplaced = await authed(cookie, "/api/v1/imports/current/parts?offset=1", {
      method: "POST",
      body: bytes.subarray(half) as unknown as BodyInit,
    });
    expect(misplaced.status).toBe(409);
    expect(((await misplaced.json()) as { error: string }).error).toBe("bad_offset");

    const last = await authed(cookie, `/api/v1/imports/current/parts?offset=${half}`, {
      method: "POST",
      body: bytes.subarray(half) as unknown as BodyInit,
    });
    expect(last.status).toBe(202);
    expect((await last.json()) as ImportJobDto).toMatchObject({ source: "tessie", phase: "importing" });
  });
});

describe("earlier imports on record", () => {
  /** An import kept as a whole, as an earlier version wrote it: a row, and history rows carrying its id. */
  async function earlierImport(carId: number, status: string): Promise<number> {
    await env.DB.prepare(
      "INSERT INTO cars (id, eid, vid, vin, name, inserted_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0)",
    )
      .bind(carId, carId, carId, `VIN${carId}`, `Car ${carId}`)
      .run();
    const row = await env.DB.prepare(
      "INSERT INTO imports (car_id, source, label, status, counts, created_at) " +
        "VALUES (?, 'backup', 'old.bck', ?, '{\"drives\":2,\"positions\":3}', 0) RETURNING id",
    )
      .bind(carId, status)
      .first<{ id: number }>();
    const importId = row!.id;
    for (const at of [1_000, 2_000]) {
      const drive = await env.DB.prepare(
        "INSERT INTO drives (car_id, start_date_at, import_id) VALUES (?, ?, ?) RETURNING id",
      )
        .bind(carId, at, importId)
        .first<{ id: number }>();
      await env.DB.prepare(
        "INSERT INTO positions (car_id, drive_id, date_at, latitude, longitude, import_id) VALUES (?, ?, ?, 52.5, 13.4, ?)",
      )
        .bind(carId, drive!.id, at, importId)
        .run();
    }
    return importId;
  }

  async function countFor(table: string, carId: number): Promise<number> {
    const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE car_id = ?`)
      .bind(carId)
      .first<{ n: number }>();
    return row!.n;
  }

  it("lists each one, and deletes one with everything it brought, leaving what EVBook logged", async () => {
    await earlierImport(1, "done");
    const second = await earlierImport(2, "done");
    // A drive EVBook logged itself for the same car.
    await env.DB.prepare("INSERT INTO drives (car_id, start_date_at) VALUES (2, 9000)").run();

    const history = await getJson<ImportRecordDto[]>(cookie, "/api/v1/imports/history");
    expect(history.map((record) => record.id)).toEqual([second, second - 1]);
    expect(history[0]).toMatchObject({
      carName: "Car 2",
      source: "backup",
      label: "old.bck",
      status: "done",
      drives: 2,
    });

    const deleted = await authed(cookie, `/api/v1/imports/history/${second}`, { method: "DELETE" });
    expect(deleted.status).toBe(200);
    expect(((await deleted.json()) as { done: boolean }).done).toBe(true);
    expect(await countFor("drives", 2)).toBe(1);
    expect(await countFor("positions", 2)).toBe(0);
    expect(await countFor("drives", 1)).toBe(2);
    expect(await getJson<ImportRecordDto[]>(cookie, "/api/v1/imports/history")).toHaveLength(1);

    const missing = await authed(cookie, `/api/v1/imports/history/${second}`, { method: "DELETE" });
    expect(missing.status).toBe(404);
  });

  it("calls one left importing stopped: nothing writes them any more", async () => {
    await earlierImport(7, "importing");
    // Not even while an import of another kind runs.
    expect((await upload()).status).toBe(202);
    const history = await getJson<ImportRecordDto[]>(cookie, "/api/v1/imports/history");
    expect(history.map((record) => record.status)).toEqual(["stopped"]);
  });

  it("can be deleted while an import runs: that import never writes these", async () => {
    const id = await earlierImport(3, "importing");
    expect((await upload()).status).toBe(202);
    const deleted = await authed(cookie, `/api/v1/imports/history/${id}`, { method: "DELETE" });
    expect(deleted.status).toBe(200);
    expect(await countFor("drives", 3)).toBe(0);
  });
});
