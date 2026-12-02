import type { ActorStorage } from "../src/platform/ports";

/** An `ActorStorage` in memory, with its contents and alarm open to the spec. */
export interface MemoryStorage extends ActorStorage {
  /** What is stored, by key. A spec may read it, or plant a value directly. */
  readonly data: Map<string, unknown>;
  /** The alarm set, or null; synchronous, for loops that run alarms out. */
  alarm(): number | null;
}

/**
 * The actor storage the specs run actors on: a map, and one alarm.
 *
 * Values are copied on the way in and out, as a Durable Object's storage
 * copies them, so an actor that changes an object after storing it, or a spec
 * that changes one it read, does not change what is stored.
 */
export function memoryStorage(): MemoryStorage {
  const data = new Map<string, unknown>();
  let alarm: number | null = null;
  const storage = {
    data,
    alarm: () => alarm,
    get: async (key: string) => structuredClone(data.get(key)),
    put: async (keyOrEntries: string | Record<string, unknown>, value?: unknown) => {
      const entries = typeof keyOrEntries === "string" ? { [keyOrEntries]: value } : keyOrEntries;
      for (const [key, entry] of Object.entries(entries)) data.set(key, structuredClone(entry));
    },
    delete: async (keyOrKeys: string | string[]) => {
      const keys = typeof keyOrKeys === "string" ? [keyOrKeys] : keyOrKeys;
      const deleted = keys.filter((key) => data.delete(key)).length;
      return typeof keyOrKeys === "string" ? deleted > 0 : deleted;
    },
    deleteAll: async () => data.clear(),
    list: async ({ prefix }: { prefix: string }) =>
      new Map([...data].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => [key, structuredClone(value)])),
    getAlarm: async () => alarm,
    setAlarm: async (at: number) => {
      alarm = at;
    },
    deleteAlarm: async () => {
      alarm = null;
    },
  };
  return storage as unknown as MemoryStorage;
}
