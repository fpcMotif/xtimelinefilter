import { signal, type ReadonlySignal } from "@preact/signals-core";

import {
  applyFilterCommand,
  bindingKey,
  defaultFilterState,
  normalizeFilterState,
  normalizeLangs,
  selectionChanged,
  type FilterCommand,
} from "@/core/filter-domain";
import type {
  CriterionId,
  FilterMode,
  FilterScope,
  FilterScopeKey,
  FilterState,
  LinkRule,
} from "@/core/filter-types";
import { requestFilterCommand, requestFilterRead } from "@/core/protocol";
import { syncArea, type StorageLike } from "@/core/storage-areas";
import { STORAGE_KEYS } from "@/core/storage-keys";
import { watchStorageKey } from "@/core/storage-sync";
import { syncedStore } from "@/core/synced-store";
import { hasWorkerTransport } from "@/core/worker-transport";

export { normalizeFilterState, normalizeLangs } from "@/core/filter-domain";

const KEY = STORAGE_KEYS.filter;

/** How long a tab waits for its last reply's storage echo before it reads authority. */
export const FILTER_ECHO_GRACE_MS = 1_000;

const sameValue = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && sameValue(left[key], right[key]))
  );
};
const sameFilterState = (a: FilterState, b: FilterState): boolean => sameValue(a, b);

export interface FilterStore {
  readonly state: ReadonlySignal<FilterState>;
  /** Transient "show all hidden" peek. It is never persisted or synced. */
  readonly revealed: ReadonlySignal<boolean>;
  cycle(id: CriterionId): void;
  setMode(id: CriterionId, mode: FilterMode): void;
  setOnlyMyLanguages(on: boolean): void;
  setMyLanguages(langs: readonly string[]): void;
  setLinkRules(rules: LinkRule[]): void;
  setEnabled(on: boolean): void;
  setCompactHidden(on: boolean): void;
  setRevealed(on: boolean): void;
  savePreset(name: string): string;
  applyPreset(id: string): void;
  renamePreset(id: string, name: string): void;
  deletePreset(id: string): void;
  /** Make the scope keyed by `key` carry `presetId`; no-op if it does not exist. */
  bindScope(key: FilterScopeKey, presetId: string): void;
  /** Drop that scope's binding, returning it to the shared selection. */
  unbindScope(key: FilterScopeKey): void;
  /**
   * Arrive at a timeline: if it carries a binding, apply that preset. Called on
   * every SPA route change, so it must stay cheap and idempotent.
   */
  enterScope(scope: FilterScope | null): void;
  load(): Promise<void>;
  /** Intentional full replacement used by the conductor's one-entry undo. */
  restore(state: FilterState): void;
  dispose(): void;
}

export interface FilterStoreDeps {
  /** Test/non-extension authority. Production uses the worker command protocol. */
  storage?: StorageLike;
  navLanguages?: readonly string[];
}

const resumesFiltering = (
  command: FilterCommand,
  before: FilterState,
  after: FilterState,
): boolean => {
  switch (command.type) {
    case "cycle":
    case "set-mode":
    case "set-only-my-languages":
    case "set-my-languages":
    case "set-link-rules":
    case "set-enabled":
    case "restore":
      return true;
    case "apply-preset":
      return before !== after;
    case "set-compact-hidden":
    case "save-preset":
    case "rename-preset":
    case "delete-preset":
    // Binding a scope only records which preset it carries; the live selection
    // is untouched until the user actually arrives at that scope.
    case "bind-scope":
    case "unbind-scope":
      return false;
  }
};

/**
 * Reactive Filter facade. In an extension, the worker serializes semantic
 * commands against current storage authority. Injected storage retains the
 * synchronous, direct adapter used by unit tests and non-extension hosts.
 */
export function createFilterStore(deps: FilterStoreDeps = {}): FilterStore {
  const navLanguages =
    deps.navLanguages ?? (typeof navigator !== "undefined" ? navigator.languages : []);
  const defaults = defaultFilterState(navLanguages);
  const workerBacked = deps.storage === undefined && hasWorkerTransport();
  const raw = workerBacked
    ? undefined
    : syncedStore<FilterState>(KEY, defaults, deps.storage ?? syncArea());
  const normalize = (value: unknown): FilterState => normalizeFilterState(value, defaults);
  const state = signal<FilterState>(normalize(raw?.current() ?? defaults));
  const revealed = signal(false);
  let confirmed = state.value;
  let writes = Promise.resolve<unknown>(undefined);
  let disposed = false;

  const resumeFiltering = (): void => {
    if (revealed.value) revealed.value = false;
  };
  const adopt = (next: FilterState): void => {
    if (selectionChanged(state.value, next)) resumeFiltering();
    confirmed = next;
    if (!sameFilterState(state.value, next)) state.value = next;
  };
  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = writes.then(operation, operation);
    writes = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  // Replies and storage events travel separate lanes. Only events keep storage
  // order, so the store places each reply by finding that reply's own echo.
  let pendingWorkerCommands = 0;
  let eventsWhilePending: FilterState[] = [];
  let unechoedReply: FilterState | null = null;
  let awaitedEcho: FilterState | null = null;
  let ignoredWhileAwaiting = false;
  let echoGrace: ReturnType<typeof setTimeout> | undefined;

  /** Drops the events up to the echo of `reply`. True when that echo was among them. */
  const consumeEchoOf = (reply: FilterState): boolean => {
    const index = eventsWhilePending.findLastIndex((event) => sameFilterState(event, reply));
    if (index < 0) return false;
    eventsWhilePending = eventsWhilePending.slice(index + 1);
    return true;
  };
  const reconcile = (): void => {
    const shown = state.value;
    void enqueue(() => requestFilterRead(defaults.myLanguages)).then(
      (authority) => {
        if (disposed || pendingWorkerCommands > 0 || awaitedEcho !== null) return;
        confirmed = authority;
        if (state.value === shown) adopt(authority);
      },
      () => undefined,
    );
  };
  const awaitEcho = (reply: FilterState | null): void => {
    clearTimeout(echoGrace);
    awaitedEcho = reply;
    ignoredWhileAwaiting = false;
    if (reply === null) return;
    echoGrace = setTimeout(() => {
      // The fan-out is best effort. If the echo was lost, an ignored event may
      // have been newer, so ask authority directly.
      const ignored = ignoredWhileAwaiting;
      awaitEcho(null);
      if (ignored && pendingWorkerCommands === 0) reconcile();
    }, FILTER_ECHO_GRACE_MS);
  };
  const adoptWorkerEvent = (next: FilterState): void => {
    if (pendingWorkerCommands > 0) {
      // A pending command's reply decides whether this event is older or newer.
      eventsWhilePending.push(next);
      confirmed = next;
      return;
    }
    if (awaitedEcho !== null) {
      // Events keep storage order, so everything before the awaited echo is older.
      if (!sameFilterState(next, awaitedEcho)) {
        ignoredWhileAwaiting = true;
        return;
      }
      awaitEcho(null);
    }
    adopt(next);
  };

  const stopExternalChanges = workerBacked
    ? watchStorageKey("sync", KEY, ({ newValue }) => adoptWorkerEvent(normalize(newValue)))
    : raw!.onExternalChange((next) => adopt(normalize(next)));

  function persistRaw(snapshot: FilterState): void {
    void raw!.write(snapshot).then(
      () => {
        if (raw!.current() === snapshot && state.value !== snapshot)
          state.value = normalize(raw!.current());
        confirmed = normalize(raw!.current());
      },
      () => {
        if (state.value === snapshot) state.value = confirmed;
      },
    );
  }

  function persistWorker(command: FilterCommand, optimistic: FilterState): void {
    pendingWorkerCommands += 1;
    awaitEcho(null);
    void enqueue(() => requestFilterCommand(command, defaults.myLanguages)).then(
      (authority) => {
        pendingWorkerCommands -= 1;
        if (consumeEchoOf(authority)) {
          unechoedReply = null;
        } else {
          // Without its echo, every event seen so far is older than this reply.
          // An unchanged value writes nothing, so it sends no echo.
          unechoedReply = sameFilterState(confirmed, authority) ? null : authority;
          eventsWhilePending = [];
        }
        confirmed = eventsWhilePending.at(-1) ?? authority;
        if (pendingWorkerCommands > 0) return;
        eventsWhilePending = [];
        awaitEcho(unechoedReply);
        unechoedReply = null;
        // A newer local command remains optimistically visible until its own reply.
        if (state.value === optimistic) adopt(confirmed);
      },
      () => {
        pendingWorkerCommands -= 1;
        if (unechoedReply !== null) {
          if (consumeEchoOf(unechoedReply)) unechoedReply = null;
          else confirmed = unechoedReply;
        }
        if (pendingWorkerCommands === 0) {
          eventsWhilePending = [];
          awaitEcho(unechoedReply);
          unechoedReply = null;
        }
        // Public mutators are fail-soft. Only roll back their own still-visible snapshot.
        if (state.value === optimistic) state.value = confirmed;
      },
    );
  }

  function dispatch(command: FilterCommand): void {
    const before = state.value;
    const optimistic = applyFilterCommand(before, command);
    if (resumesFiltering(command, before, optimistic)) resumeFiltering();
    state.value = optimistic;
    if (workerBacked) persistWorker(command, optimistic);
    else persistRaw(optimistic);
  }

  return {
    state,
    revealed,
    cycle: (id) => dispatch({ type: "cycle", id }),
    setMode: (id, mode) => dispatch({ type: "set-mode", id, mode }),
    setOnlyMyLanguages: (on) => dispatch({ type: "set-only-my-languages", on }),
    setMyLanguages: (languages) =>
      dispatch({ type: "set-my-languages", languages: normalizeLangs(languages) }),
    setLinkRules: (rules) =>
      dispatch({ type: "set-link-rules", rules: rules.map((rule) => ({ ...rule })) }),
    setEnabled: (on) => dispatch({ type: "set-enabled", on }),
    setCompactHidden: (on) => dispatch({ type: "set-compact-hidden", on }),
    setRevealed: (on) => {
      revealed.value = on && state.value.enabled;
    },
    savePreset(name) {
      const id = globalThis.crypto.randomUUID();
      dispatch({ type: "save-preset", id, name });
      return id;
    },
    applyPreset: (id) => dispatch({ type: "apply-preset", id }),
    renamePreset: (id, name) => dispatch({ type: "rename-preset", id, name }),
    deletePreset: (id) => dispatch({ type: "delete-preset", id }),
    bindScope: (key, presetId) => dispatch({ type: "bind-scope", key, presetId }),
    unbindScope: (key) => dispatch({ type: "unbind-scope", key }),
    enterScope(scope) {
      if (scope === null) return;
      const key = bindingKey(scope);
      if (key === null) return;
      const presetId = state.value.scopeBindings[key];
      if (presetId === undefined) return;
      const command: FilterCommand = { type: "apply-preset", id: presetId };
      // x.com fires route changes constantly, and re-applying a preset that is
      // already showing would persist an identical snapshot every time — the
      // sync-quota burn that reads to the user as UI latency. So apply locally
      // first purely as a predicate: authority re-applies the command itself, so
      // this result must be discarded either way, and only a real change is
      // worth a dispatch.
      if (!selectionChanged(state.value, applyFilterCommand(state.value, command))) return;
      // Deliberately not routed through the controller's fail-open wall: that
      // wall arms shared Undo, and arming it on every navigation would evict the
      // user's one real Undo entry. Arrival is not a user command.
      dispatch(command);
    },
    async load() {
      if (workerBacked) {
        const startedAt = state.value;
        try {
          const authority = await requestFilterRead(defaults.myLanguages);
          confirmed = authority;
          if (state.value === startedAt) state.value = authority;
        } catch {
          // Defaults remain visible if the service worker is unavailable.
        }
        return;
      }
      await raw!.hydrate().catch(() => {});
      const next = normalize(raw!.current());
      confirmed = next;
      state.value = next;
    },
    restore: (next) => dispatch({ type: "restore", state: normalize(next) }),
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(echoGrace);
      stopExternalChanges();
    },
  };
}
