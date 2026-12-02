import type { PositionAttrs } from "./tesla/payload";

/**
 * A position waiting to be written, with the drive it belongs to (null when it
 * belongs to none). The vehicle actor keeps these under its `buffer` key and an
 * import's replay in memory, and both write them in batches.
 */
export interface BufferedPosition {
  driveId: number | null;
  attrs: PositionAttrs;
}
