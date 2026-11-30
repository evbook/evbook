import { Hono } from "hono";
import { listSources } from "../core/import/sources";
import { purgeImport } from "../core/import/purge";
import type { ImportJobDto, ImportRecordDto, ImportSourceDto } from "@shared/api-types";
import type { AppEnv } from "../platform/env";
import { rejectInDemo } from "./demo";
import { routeId } from "./query";

/**
 * Upload and monitor a history import.
 *
 * The upload streams straight into `ImportDO`, which then works through it on
 * alarms — so this handler returns as soon as the bytes are parked, and the SPA
 * polls for progress. One import at a time, which keeps the story simple and
 * stops two of them fighting over the same car.
 */

/**
 * One request's worth. Generous for a vendor export (Tessie's two-year zip is
 * about 10 MB), and under the 100 MB a Worker accepts per request — a bigger
 * file (a TeslaMate backup of several years) comes in several parts.
 */
const MAX_UPLOAD_BYTES = 96 * 1024 * 1024;

/** All parts together. The upload sits in the import actor's storage while it runs. */
const MAX_TOTAL_BYTES = 4 * 1024 * 1024 * 1024;

/** Round trips one delete request may spend before handing back to the client. */
const DELETE_BUDGET_MS = 20_000;

/** Bytes per RPC into the Durable Object. */
const SLICE_BYTES = 1024 * 1024;

function importer(env: AppEnv) {
  return env.actors.importer();
}

function numberParam(value: string | undefined): number | undefined {
  if (value === undefined || value === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export const importRoutes = new Hono<{ Bindings: AppEnv }>()
  /** What this build can read. */
  .get("/imports/sources", (c) => {
    const sources: ImportSourceDto[] = listSources().map((source) => ({
      id: source.id,
      label: source.label,
      describe: source.describe,
      howToExport: source.howToExport ?? null,
      accept: source.accept ?? null,
    }));
    return c.json(sources);
  })

  .get("/imports/current", async (c) => {
    const job = await importer(c.env).status();
    return c.json<ImportJobDto | null>(job);
  })

  /** Stops a running import, keeping the upload so it can be resumed. */
  .delete("/imports/current", rejectInDemo(), async (c) => {
    const stub = importer(c.env);
    if (c.req.query("discard") === "true") await stub.discard();
    else await stub.cancel();
    return c.body(null, 204);
  })

  /** Carries on from where a stopped or failed import got to. */
  .post("/imports/current/resume", rejectInDemo(), async (c) => {
    try {
      return c.json(await importer(c.env).resume(), 202);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: "not_resumable", message }, 409);
    }
  })

  /**
   * The export itself, as the raw request body. Query parameters carry the
   * options the CLI takes as flags. With `more=true` this is only the first
   * part: the rest follow through `/imports/current/parts`, and the last one
   * starts the import.
   */
  .post("/imports", rejectInDemo(), async (c) => {
    const stub = importer(c.env);
    const existing = await stub.status();
    if (existing && (existing.phase === "importing" || existing.phase === "uploading")) {
      // Swallow the body we are not going to use. Cancelling it would say the
      // same thing in fewer bytes, but workerd then logs an uncaught
      // "can't read from request stream" for the response outrunning the
      // stream, which reads as a failure in the test output. The bytes are
      // bounded by the platform's request cap and cost a rare mistaken upload.
      await c.req.raw.body?.pipeTo(new WritableStream());
      return c.json({ error: "import_in_progress", message: "An import is already running." }, 409);
    }

    const body = c.req.raw.body;
    if (!body) return c.json({ error: "empty_body", message: "Send the export as the request body." }, 400);

    const label = c.req.query("filename") ?? "export.zip";
    const uploadId = await stub.begin(label);
    const received = await receive(stub, body, uploadId, 0);
    if ("error" in received) return c.json(received, received.status);
    if (c.req.query("more") === "true") return c.json(await stub.status(), 202);
    return startImport(c.env, c.req.query.bind(c.req));
  })

  /**
   * A further part of an upload begun with `more=true`. `offset` must be where
   * the previous part ended, so a retried or reordered part cannot corrupt the
   * file; the part without `more=true` starts the import.
   */
  .post("/imports/current/parts", rejectInDemo(), async (c) => {
    const stub = importer(c.env);
    const existing = await stub.status();
    const body = c.req.raw.body;
    if (!existing || existing.phase !== "uploading" || !body) {
      await body?.pipeTo(new WritableStream());
      return c.json({ error: "not_uploading", message: "There is no upload waiting for more parts." }, 409);
    }
    const offset = numberParam(c.req.query("offset")) ?? -1;
    const size = await stub.uploadedBytes();
    if (offset !== size) {
      await body.pipeTo(new WritableStream());
      return c.json({ error: "bad_offset", message: `Expected the part starting at byte ${size}.` }, 409);
    }
    const received = await receive(stub, body, existing.id, size);
    if ("error" in received) return c.json(received, received.status);
    if (c.req.query("more") === "true") return c.json(await stub.status(), 202);
    return startImport(c.env, c.req.query.bind(c.req));
  })

  /** Every direct import on record, newest first, per car. */
  .get("/imports/history", async (c) => {
    // Imports stopped before the actor marked them say "importing" still. With
    // nothing running, that cannot be true.
    const live = await importer(c.env).status();
    const running = live?.phase === "importing" || live?.phase === "uploading";
    const rows = await c.env.DB.prepare(
      `SELECT i.id, i.car_id, c.name AS car_name, c.vin, i.source, i.label, i.status, i.cutoff_at, i.counts,
              i.first_at, i.last_at, i.created_at
         FROM imports i JOIN cars c ON c.id = i.car_id
        ORDER BY i.id DESC`,
    ).all<{
      id: number;
      car_id: number;
      car_name: string | null;
      vin: string;
      source: string;
      label: string | null;
      status: ImportRecordDto["status"];
      cutoff_at: number | null;
      counts: string | null;
      first_at: number | null;
      last_at: number | null;
      created_at: number;
    }>();
    return c.json<ImportRecordDto[]>(
      rows.results.map((row) => {
        const counts = parseCounts(row.counts);
        return {
          id: row.id,
          carId: row.car_id,
          carName: row.car_name,
          vin: row.vin,
          source: row.source,
          label: row.label,
          status: row.status === "importing" && !running ? "stopped" : row.status,
          cutoffAt: row.cutoff_at,
          firstAt: row.first_at,
          lastAt: row.last_at,
          drives: counts.drives ?? 0,
          chargingProcesses: counts.chargingProcesses ?? 0,
          positions: counts.positions ?? 0,
          skippedOverlapping: counts.skippedOverlapping ?? 0,
          skippedUnfinished: counts.skippedUnfinished ?? 0,
          createdAt: row.created_at,
        };
      }),
    );
  })

  /**
   * Removes everything one import brought. A big import is millions of rows, so
   * this deletes for a while and answers 202 with `done: false` when there is
   * more; ask again until it says `done: true`.
   */
  .delete("/imports/history/:id", rejectInDemo(), async (c) => {
    const id = routeId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid_id" }, 400);
    const row = await c.env.DB.prepare("SELECT id, status FROM imports WHERE id = ?")
      .bind(id)
      .first<{ id: number; status: string }>();
    if (!row) return c.json({ error: "not_found", message: "No such import." }, 404);
    const current = await importer(c.env).status();
    if (row.status === "importing" && current && (current.phase === "importing" || current.phase === "uploading")) {
      return c.json({ error: "import_in_progress", message: "Stop the running import before deleting it." }, 409);
    }
    await c.env.DB.prepare("UPDATE imports SET status = 'deleting' WHERE id = ?").bind(id).run();
    const startedAt = Date.now();
    const result = await purgeImport(c.env.DB, id, () => Date.now() - startedAt > DELETE_BUDGET_MS);
    return c.json({ done: result.done, deleted: result.deleted }, result.done ? 200 : 202);
  });

type Stub = ReturnType<typeof importer>;

/** Streams one request body into the actor in slices; reports a refusal as an error body. */
async function receive(
  stub: Stub,
  body: ReadableStream<Uint8Array>,
  uploadId: string,
  already: number,
): Promise<{ total: number } | { error: string; message: string; status: 400 | 409 | 413 }> {
  const reader = body.getReader();
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;
  let total = 0;
  /** Where the next piece goes. */
  let offset = already;
  let refused = false;

  const flush = async () => {
    if (pendingBytes === 0) return;
    const slice = new Uint8Array(pendingBytes);
    let at = 0;
    for (const part of pending) {
      slice.set(part, at);
      at += part.length;
    }
    pending = [];
    pendingBytes = 0;
    if (!(await stub.append(uploadId, offset, slice))) {
      refused = true;
      throw new Error("refused");
    }
    offset += slice.length;
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_UPLOAD_BYTES || already + total > MAX_TOTAL_BYTES) {
        await reader.cancel();
        await stub.discard();
        return {
          error: "too_large",
          message:
            total > MAX_UPLOAD_BYTES
              ? `Send files over ${MAX_UPLOAD_BYTES >> 20} MB in parts.`
              : `Exports over ${MAX_TOTAL_BYTES / 1024 ** 3} GB are not accepted.`,
          status: 413,
        };
      }
      pending.push(value);
      pendingBytes += value.byteLength;
      if (pendingBytes >= SLICE_BYTES) await flush();
    }
    await flush();
  } catch (error) {
    if (refused) {
      // Another request got there first (the same part twice), or the upload
      // was cancelled or replaced: that upload is not this request's to discard.
      await reader.cancel().catch(() => {});
      return {
        error: "bad_offset",
        message: "This part no longer fits the upload: it was sent twice, or the upload was replaced.",
        status: 409,
      };
    }
    await stub.discard();
    console.warn("[imports] upload failed:", error);
    return { error: "upload_failed", message: "The upload broke off before it was complete.", status: 400 };
  }

  if (total === 0) {
    await stub.discard();
    return { error: "empty_body", message: "The upload was empty.", status: 400 };
  }
  return { total };
}

async function startImport(env: AppEnv, query: (name: string) => string | undefined): Promise<Response> {
  const job = await importer(env)
    .start({
      sourceId: query("source"),
      vin: query("vin"),
      carId: numberParam(query("carId")),
      carName: query("name"),
      since: numberParam(query("since")),
      until: numberParam(query("until")),
      geocode: query("geocode") === "true",
      geocodeRadiusMeters: numberParam(query("geocodeRadius")),
    })
    // Discarded while it was starting: there is no job to report.
    .catch(async (error: unknown) => {
      if (await importer(env).status()) throw error;
      return null;
    });
  if (!job) return Response.json({ error: "not_uploading", message: "The upload was discarded." }, { status: 409 });
  return Response.json(job, { status: job.phase === "failed" ? 422 : 202 });
}

function parseCounts(text: string | null): Record<string, number | undefined> {
  if (!text) return {};
  try {
    return JSON.parse(text) as Record<string, number>;
  } catch {
    return {};
  }
}
