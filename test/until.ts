/**
 * Waits for real work to get somewhere — a request to reach a fake, say — where
 * sleeping a fixed time would be a guess. Encryption runs off the main thread, so
 * how many turns of the event loop it takes depends on how busy the machine is.
 */
export async function until(reached: () => boolean): Promise<void> {
  while (!reached()) await new Promise((resolve) => setTimeout(resolve, 1));
}
