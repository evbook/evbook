import { useEffect, useRef, useState } from "react";

/**
 * How long typing or dragging has to pause before a filter is applied. Each
 * applied filter is a new query, so without the pause a search fetched once per
 * keystroke and a slider once per pixel of drag.
 */
const FILTER_DEBOUNCE_MS = 250;

/**
 * What a debounced control shows, against what its owner holds.
 *
 * `draft` is what the user has entered and the owner has not caught up with;
 * `committed` the last draft handed to the owner; `seen` the owner's value at
 * the last render; `epoch` counts changes made by someone else.
 */
export interface DraftState<T> {
  draft: { value: T } | null;
  committed: { value: T } | null;
  seen: T;
  epoch: number;
}

export function initialDraft<T>(value: T): DraftState<T> {
  return { draft: null, committed: null, seen: value, epoch: 0 };
}

/**
 * The state after the owner's value has become `value`. Our own commit landing
 * keeps whatever has been typed since; a change from anywhere else (a chip
 * cleared, "Clear all") wins over the draft, and bumps the epoch so a pending
 * commit is dropped rather than put back over it. Returns the same object when
 * nothing changed.
 */
export function reconcileDraft<T>(state: DraftState<T>, value: T, equal: (a: T, b: T) => boolean): DraftState<T> {
  if (equal(state.seen, value)) return state;
  if (state.committed && equal(state.committed.value, value)) {
    const caughtUp = state.draft != null && equal(state.draft.value, value);
    return { ...state, seen: value, draft: caughtUp ? null : state.draft };
  }
  return { draft: null, committed: null, seen: value, epoch: state.epoch + 1 };
}

/**
 * A control's value that follows its owner's, but hands changes back only once
 * the user pauses. The control redraws on every keystroke or pixel from the
 * draft; the owner — the URL, and every query keyed on it — hears once.
 *
 * `equal` compares values: a filter state rebuilt from the URL is a new object
 * on every change, so identity would mistake it for someone else's edit.
 */
export function useDebouncedInput<T>(
  value: T,
  commit: (next: T) => void,
  equal: (a: T, b: T) => boolean = Object.is,
  delay = FILTER_DEBOUNCE_MS,
): [T, (next: T) => void] {
  const [stored, setStored] = useState(() => initialDraft(value));
  const state = reconcileDraft(stored, value, equal);
  // The documented way to adjust state to a changed prop: during render, and
  // only when it actually changed.
  if (state !== stored) setStored(state);

  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latestCommit = useRef(commit);
  useEffect(() => {
    latestCommit.current = commit;
  });
  // Someone else changed the value: what was about to be applied is stale.
  useEffect(() => clearTimeout(timer.current), [state.epoch]);
  useEffect(() => () => clearTimeout(timer.current), []);

  const set = (next: T) => {
    setStored((current) => ({ ...current, draft: { value: next } }));
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      latestCommit.current(next);
      setStored((current) => ({ ...current, committed: { value: next } }));
    }, delay);
  };

  return [state.draft ? state.draft.value : value, set];
}
