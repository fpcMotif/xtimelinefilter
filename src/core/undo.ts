import type { ToastTimers } from "@/core/toast-store";

/** Mute/assign undo window (story beat 6: "Z, 10s window"). */
export const UNDO_WINDOW_MS = 10_000;

/** One armed undo, bound to the action that armed it. */
export interface UndoHandle {
  /** Run this undo once inside its own window; false when spent or expired. */
  run: () => boolean;
}

/**
 * Tracks the single most recent undoable action so the global `Z` key can
 * trigger it inside its window (story beats 4 & 6). Arming replaces the undo
 * `Z` reaches; the replaced undo stays reachable only through its own handle,
 * so a toast button always reverses the action that toast reported. Expiry
 * disarms silently.
 */
export interface UndoRegistry {
  arm: (run: () => void, windowMs: number) => UndoHandle;
  /** Run + disarm the most recent undo; false if none is armed. */
  trigger: () => boolean;
  disarm: () => void;
}

const realTimers: ToastTimers = {
  setTimer: (fn, ms) => window.setTimeout(fn, ms),
  clearTimer: (id) => window.clearTimeout(id),
};

export function createUndoRegistry(timers: ToastTimers = realTimers): UndoRegistry {
  interface Entry {
    run: () => void;
    timer: number;
    spent: boolean;
  }
  let latest: Entry | null = null;

  function retire(entry: Entry): void {
    if (entry.spent) return;
    entry.spent = true;
    timers.clearTimer(entry.timer);
    if (latest === entry) latest = null;
  }

  function fire(entry: Entry): boolean {
    if (entry.spent) return false;
    retire(entry);
    try {
      entry.run();
    } catch (err) {
      // One registry is shared across the assign and filter flows (ADR-0010).
      // A throwing filter/mirror undo callback must never propagate into the
      // keyboard layer and break the X flow — swallow it (already disarmed).
      console.warn("[Lasso] undo callback threw", err);
    }
    return true;
  }

  return {
    arm(run, windowMs) {
      const entry: Entry = { run, timer: 0, spent: false };
      entry.timer = timers.setTimer(() => retire(entry), windowMs);
      latest = entry;
      return { run: () => fire(entry) };
    },
    trigger() {
      return latest ? fire(latest) : false;
    },
    disarm() {
      if (latest) retire(latest);
    },
  };
}
