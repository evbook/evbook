import { linesFromChunks } from "./csv";
import { inflate, readRange, readZipEntries, readZipEntry, type ByteReader, type ZipEntry } from "./zip";
import type { BundleEntry, ImportBundle } from "./types";

/** Portable `ImportBundle` implementations. Reading from disk lives in the CLI. */

/** Reads an export straight out of its zip, without unpacking it. */
export function zipBundle(label: string, reader: ByteReader): ImportBundle {
  let cached: ZipEntry[] | null = null;

  async function zipEntries(): Promise<ZipEntry[]> {
    cached ??= await readZipEntries(reader);
    return cached;
  }

  return {
    label,
    async entries(): Promise<BundleEntry[]> {
      return (await zipEntries()).map((entry) => ({
        path: entry.path,
        name: baseName(entry.path),
        size: entry.uncompressedSize,
      }));
    },
    lines(path: string): AsyncIterable<string> {
      return linesFromChunks(
        (async function* () {
          const entry = (await zipEntries()).find((candidate) => candidate.path === path);
          if (!entry) throw new Error(`${path} is not in ${label}`);
          yield* readZipEntry(reader, entry);
        })(),
      );
    },
  };
}

/**
 * Whatever the user picked. A zip is read entry by entry; any other file is a
 * bundle of one entry, gunzipped on the fly when it starts with gzip's magic
 * bytes, and left to the adapters to recognise. A file named `.zip` that is not
 * one is reported as such rather than as no service recognising it.
 */
export async function fileBundle(label: string, reader: ByteReader): Promise<ImportBundle> {
  if (reader.size === 0) throw new Error("the file is empty");
  const head = await reader.read(0, 4);
  const isZip = head[0] === 0x50 && head[1] === 0x4b;
  if (isZip || label.toLowerCase().endsWith(".zip")) {
    const bundle = zipBundle(label, reader);
    await bundle.entries();
    return bundle;
  }
  return singleFileBundle(label, reader, head[0] === 0x1f && head[1] === 0x8b);
}

/** One file, plain or gzipped, as a bundle with one entry named after it. */
export function singleFileBundle(label: string, reader: ByteReader, gzipped: boolean): ImportBundle {
  const path = gzipped ? label.replace(/\.gz$/i, "") : label;
  return {
    label,
    async entries(): Promise<BundleEntry[]> {
      return [{ path, name: baseName(path), size: gzipped ? null : reader.size }];
    },
    lines(wanted: string): AsyncIterable<string> {
      if (wanted !== path) throw new Error(`${wanted} is not in ${label}`);
      const raw = readRange(reader, 0, reader.size);
      return linesFromChunks(gzipped ? inflate(raw, "gzip") : raw);
    },
  };
}

/** In-memory bundle — what the adapter specs are written against. */
export function memoryBundle(label: string, files: Record<string, string>): ImportBundle {
  return {
    label,
    async entries(): Promise<BundleEntry[]> {
      return Object.entries(files).map(([path, content]) => ({
        path,
        name: baseName(path),
        size: content.length,
      }));
    },
    lines(path: string): AsyncIterable<string> {
      const content = files[path];
      if (content === undefined) throw new Error(`${path} is not in ${label}`);
      return (async function* () {
        for (const line of content.split("\n")) {
          yield line.endsWith("\r") ? line.slice(0, -1) : line;
        }
      })();
    },
  };
}

export function baseName(path: string): string {
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return (slash === -1 ? path : path.slice(slash + 1)).toLowerCase();
}
