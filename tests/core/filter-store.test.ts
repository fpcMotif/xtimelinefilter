import { describe, expect, it, vi } from "bun:test";

import { installGlobal } from "@tests/helpers/fakes";

import {
  applyFilterCommand,
  defaultFilterState,
  isFilterCommand,
  type FilterCommand,
} from "@/core/filter-domain";
import { createFilterStore, FILTER_ECHO_GRACE_MS, normalizeFilterState } from "@/core/filter-store";
import { present } from "@/core/narrow";
import type { StorageLike } from "@/core/settings";
import { STORAGE_KEYS } from "@/core/storage-keys";

import { installOnChanged } from "../helpers/chrome-fake";

function commandOf(request: unknown): FilterCommand | undefined {
  if (typeof request !== "object" || request === null || !("command" in request)) return undefined;
  return isFilterCommand(request.command) ? request.command : undefined;
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
/** Lets a reply settle without timers, so fake-timer tests can use it too. */
const settle = async () => {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
};

describe("createFilterStore", () => {
  it("keeps the public API synchronous while sending ordered worker commands", async () => {
    const previous = globalThis.chrome;
    let authority = defaultFilterState(["en"]);
    const sendMessage = vi.fn((request: unknown) => {
      const command = commandOf(request);
      if (command) authority = applyFilterCommand(authority, command);
      return Promise.resolve({ ok: true, state: authority, written: true });
    });
    installGlobal("chrome", { ...previous, runtime: { sendMessage } });

    try {
      const s = createFilterStore({ navLanguages: ["en"] });
      s.cycle("kind:video");
      expect(s.state.value.criteria).toEqual({ "kind:video": "only" });
      s.cycle("kind:video");
      expect(s.state.value.criteria).toEqual({ "kind:video": "hide" });
      await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2));
      expect(authority.criteria).toEqual({ "kind:video": "hide" });
    } finally {
      globalThis.chrome = previous;
    }
  });

  it("binds a scope and applies it on arrival through the worker (spec #31)", async () => {
    const previous = globalThis.chrome;
    let authority = defaultFilterState(["en"]);
    const sendMessage = vi.fn((request: unknown) => {
      const command = commandOf(request);
      if (command) authority = applyFilterCommand(authority, command);
      return Promise.resolve({ ok: true, state: authority, written: true });
    });
    installGlobal("chrome", { ...previous, runtime: { sendMessage } });

    try {
      const s = createFilterStore({ navLanguages: ["en"] });
      s.setMode("kind:link", "only");
      const preset = s.savePreset("Links only");
      s.setMode("kind:link", "off");
      s.bindScope("list:123", preset);
      await vi.waitFor(() => expect(authority.scopeBindings).toEqual({ "list:123": preset }));

      // The binding reached worker authority as a real command, so arriving at
      // the scope applies it the same way the injected-storage path does.
      s.enterScope({ kind: "list", listId: "123" });
      expect(s.state.value.criteria).toEqual({ "kind:link": "only" });
      await vi.waitFor(() => expect(authority.criteria).toEqual({ "kind:link": "only" }));

      // Drift is live-only: editing here must not rewrite the binding at
      // authority, and returning must discard the edit.
      s.setMode("kind:video", "hide");
      await vi.waitFor(() => expect(authority.criteria["kind:video"]).toBe("hide"));
      expect(authority.scopeBindings).toEqual({ "list:123": preset });
      s.enterScope({ kind: "home" });
      s.enterScope({ kind: "list", listId: "123" });
      expect(s.state.value.criteria).toEqual({ "kind:link": "only" });

      // Unbind crosses the wire too, after which arrival stops applying.
      s.unbindScope("list:123");
      await vi.waitFor(() => expect(authority.scopeBindings).toEqual({}));
      s.setMode("kind:link", "off");
      s.setMode("kind:photo", "hide");
      const beforeArrival = s.state.value.criteria;
      s.enterScope({ kind: "list", listId: "123" });
      expect(s.state.value.criteria).toEqual(beforeArrival);
      expect(s.state.value.criteria).toEqual({ "kind:photo": "hide" });
    } finally {
      globalThis.chrome = previous;
    }
  });

  it("adopts worker authority, but never lets a stale read erase a newer local edit", async () => {
    const previous = globalThis.chrome;
    let resolveRead!: (value: unknown) => void;
    const read = new Promise<unknown>((resolve) => {
      resolveRead = resolve;
    });
    const authority = {
      ...defaultFilterState(["en"]),
      criteria: { "kind:photo": "hide" as const },
    };
    const sendMessage = vi.fn((request: { operation: "read" | "command" }) =>
      request.operation === "read"
        ? read
        : Promise.resolve({ ok: true, state: defaultFilterState(["en"]), written: true }),
    );
    installGlobal("chrome", { ...previous, runtime: { sendMessage } });

    try {
      const s = createFilterStore({ navLanguages: ["en"] });
      const loading = s.load();
      s.cycle("kind:video");
      resolveRead({ ok: true, state: authority });
      await loading;
      expect(s.state.value.criteria).toEqual({ "kind:video": "only" });

      const fresh = createFilterStore({ navLanguages: ["en"] });
      await fresh.load();
      expect(fresh.state.value).toEqual(authority);
    } finally {
      globalThis.chrome = previous;
    }
  });

  it("rolls back only its own failed worker command and keeps worker read failures fail-soft", async () => {
    const previous = globalThis.chrome;
    let rejectCommand!: (reason: Error) => void;
    const sendMessage = vi.fn((request: { operation: "read" | "command" }) =>
      request.operation === "read"
        ? Promise.reject(new Error("offline"))
        : new Promise<never>((_resolve, reject) => {
            rejectCommand = reject;
          }),
    );
    installGlobal("chrome", { ...previous, runtime: { sendMessage } });

    try {
      const s = createFilterStore({ navLanguages: ["en"] });
      const prior = s.state.value;
      s.setEnabled(false);
      await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
      rejectCommand(new Error("offline"));
      await vi.waitFor(() => expect(s.state.value).toBe(prior));
      expect(s.state.value).toBe(prior);
      await expect(s.load()).resolves.toBeUndefined();
      expect(s.state.value).toBe(prior);
    } finally {
      globalThis.chrome = previous;
    }
  });

  it("does not roll back a newer optimistic worker command when an older command fails", async () => {
    const previous = globalThis.chrome;
    let rejectFirst!: (reason: Error) => void;
    let resolveSecond!: (value: unknown) => void;
    let calls = 0;
    const sendMessage = vi.fn(() => {
      calls += 1;
      if (calls === 1)
        return new Promise<never>((_resolve, reject) => {
          rejectFirst = reject;
        });
      return new Promise<unknown>((resolve) => {
        resolveSecond = resolve;
      });
    });
    installGlobal("chrome", { ...previous, runtime: { sendMessage } });

    try {
      const s = createFilterStore({ navLanguages: ["en"] });
      s.setEnabled(false);
      await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
      s.setOnlyMyLanguages(true);
      const newer = s.state.value;
      rejectFirst(new Error("first command lost"));
      await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2));
      expect(s.state.value).toBe(newer);
      resolveSecond({ ok: true, state: newer, written: true });
      await vi.waitFor(() => expect(s.state.value).toBe(newer));
    } finally {
      globalThis.chrome = previous;
    }
  });

  it("accepts a verified background storage event when worker-backed", () => {
    const previous = globalThis.chrome;
    let listener: ((message: unknown, sender: chrome.runtime.MessageSender) => void) | undefined;
    const removeListener = vi.fn();
    installGlobal("chrome", {
      ...previous,
      runtime: {
        id: "extension-id",
        sendMessage: async () => ({ ok: true, state: defaultFilterState(["en"]), written: true }),
        getManifest: () => ({ background: { service_worker: "worker.js" } }),
        getURL: (path: string) => `chrome-extension://extension-id/${path}`,
        onMessage: {
          addListener: (next: typeof listener) => {
            listener = next;
          },
          removeListener,
        },
      },
    });

    try {
      const s = createFilterStore({ navLanguages: ["en"] });
      s.setRevealed(true);
      listener?.(
        {
          type: "lasso:storage-changed",
          area: "sync",
          key: STORAGE_KEYS.filter,
          oldValue: s.state.value,
          newValue: { ...s.state.value, enabled: false },
        },
        {
          id: "extension-id",
          url: "chrome-extension://extension-id/worker.js",
          origin: "chrome-extension://extension-id",
        },
      );
      expect(s.state.value.enabled).toBe(false);
      expect(s.revealed.value).toBe(false);
      s.dispose();
      expect(removeListener).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.chrome = previous;
    }
  });

  it("keeps a newer optimistic command visible when an older command's storage echo arrives", async () => {
    const previous = globalThis.chrome;
    let listener: ((message: unknown, sender: chrome.runtime.MessageSender) => void) | undefined;
    const replies: Array<(value: unknown) => void> = [];
    const sendMessage = vi.fn(
      () =>
        new Promise<unknown>((resolve) => {
          replies.push(resolve);
        }),
    );
    installGlobal("chrome", {
      ...previous,
      runtime: {
        id: "extension-id",
        sendMessage,
        getManifest: () => ({ background: { service_worker: "worker.js" } }),
        getURL: (path: string) => `chrome-extension://extension-id/${path}`,
        onMessage: {
          addListener: (next: typeof listener) => {
            listener = next;
          },
          removeListener: vi.fn(),
        },
      },
    });
    const worker: chrome.runtime.MessageSender = {
      id: "extension-id",
      url: "chrome-extension://extension-id/worker.js",
      origin: "chrome-extension://extension-id",
    };

    try {
      const s = createFilterStore({ navLanguages: ["en"] });
      const initial = s.state.value;
      s.cycle("kind:video");
      const afterFirst = s.state.value;
      await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
      s.cycle("kind:video");
      const afterSecond = s.state.value;
      expect(afterSecond.criteria).toEqual({ "kind:video": "hide" });

      // The worker accepted the first command: its reply and its storage event
      // both reach this tab before the second command's reply does.
      present(replies[0])({ ok: true, state: afterFirst, written: true });
      await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2));
      listener?.(
        {
          type: "lasso:storage-changed",
          area: "sync",
          key: STORAGE_KEYS.filter,
          oldValue: initial,
          newValue: afterFirst,
        },
        worker,
      );
      expect(s.state.value.criteria).toEqual({ "kind:video": "hide" });

      present(replies[1])({ ok: true, state: afterSecond, written: true });
      await vi.waitFor(() => expect(s.state.value).toBe(afterSecond));
      s.dispose();
    } finally {
      globalThis.chrome = previous;
    }
  });

  it("falls back to an external change that arrived while a failed command was pending", async () => {
    const previous = globalThis.chrome;
    let listener: ((message: unknown, sender: chrome.runtime.MessageSender) => void) | undefined;
    let rejectCommand!: (reason: Error) => void;
    const sendMessage = vi.fn(
      () =>
        new Promise<never>((_resolve, reject) => {
          rejectCommand = reject;
        }),
    );
    installGlobal("chrome", {
      ...previous,
      runtime: {
        id: "extension-id",
        sendMessage,
        getManifest: () => ({ background: { service_worker: "worker.js" } }),
        getURL: (path: string) => `chrome-extension://extension-id/${path}`,
        onMessage: {
          addListener: (next: typeof listener) => {
            listener = next;
          },
          removeListener: vi.fn(),
        },
      },
    });

    try {
      const s = createFilterStore({ navLanguages: ["en"] });
      const initial = s.state.value;
      s.cycle("kind:video");
      await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
      listener?.(
        {
          type: "lasso:storage-changed",
          area: "sync",
          key: STORAGE_KEYS.filter,
          oldValue: initial,
          newValue: { ...initial, compactHidden: true },
        },
        {
          id: "extension-id",
          url: "chrome-extension://extension-id/worker.js",
          origin: "chrome-extension://extension-id",
        },
      );
      rejectCommand(new Error("worker unavailable"));

      await vi.waitFor(() => expect(s.state.value.compactHidden).toBe(true));
      expect(s.state.value.criteria).toEqual({});
      s.dispose();
    } finally {
      globalThis.chrome = previous;
    }
  });

  describe("storage echoes and worker replies on separate lanes", () => {
    const WORKER: chrome.runtime.MessageSender = {
      id: "extension-id",
      url: "chrome-extension://extension-id/worker.js",
      origin: "chrome-extension://extension-id",
    };

    function workerHarness() {
      const previous = globalThis.chrome;
      let listener: ((message: unknown, sender: chrome.runtime.MessageSender) => void) | undefined;
      const commands: Array<(value: unknown) => void> = [];
      const reads: Array<(value: unknown) => void> = [];
      const sendMessage = vi.fn(
        (request: { operation: "read" | "command" }) =>
          new Promise<unknown>((resolve) => {
            (request.operation === "read" ? reads : commands).push(resolve);
          }),
      );
      installGlobal("chrome", {
        ...previous,
        runtime: {
          id: "extension-id",
          sendMessage,
          getManifest: () => ({ background: { service_worker: "worker.js" } }),
          getURL: (path: string) => `chrome-extension://extension-id/${path}`,
          onMessage: {
            addListener: (next: typeof listener) => {
              listener = next;
            },
            removeListener: vi.fn(),
          },
        },
      });
      const emit = (newValue: unknown) =>
        listener?.(
          {
            type: "lasso:storage-changed",
            area: "sync",
            key: STORAGE_KEYS.filter,
            oldValue: undefined,
            newValue,
          },
          WORKER,
        );
      const restore = () => {
        globalThis.chrome = previous;
      };
      return { commands, reads, emit, restore };
    }

    it("ignores an older command's echo that arrives after the last reply", async () => {
      const h = workerHarness();
      try {
        const s = createFilterStore({ navLanguages: ["en"] });
        s.cycle("kind:video");
        const first = s.state.value;
        await vi.waitFor(() => expect(h.commands).toHaveLength(1));
        present(h.commands[0])({ ok: true, state: first, written: true });
        await settle();
        expect(s.state.value).toEqual(first);
        s.cycle("kind:video");
        const second = s.state.value;
        await vi.waitFor(() => expect(h.commands).toHaveLength(2));
        present(h.commands[1])({ ok: true, state: second, written: true });
        await settle();
        expect(s.state.value).toEqual(second);

        // Storage order is first, then second. Both echoes trail both replies.
        h.emit(first);
        expect(s.state.value.criteria).toEqual({ "kind:video": "hide" });
        h.emit(second);
        expect(s.state.value.criteria).toEqual({ "kind:video": "hide" });

        // Once the last echo has arrived, an external change shows at once.
        h.emit({ ...second, compactHidden: true });
        expect(s.state.value.compactHidden).toBe(true);
        s.dispose();
      } finally {
        h.restore();
      }
    });

    it("keeps an external change that landed after the command but before its reply", async () => {
      const h = workerHarness();
      try {
        const s = createFilterStore({ navLanguages: ["en"] });
        s.cycle("kind:video");
        const applied = s.state.value;
        await vi.waitFor(() => expect(h.commands).toHaveLength(1));

        h.emit(applied);
        h.emit({ ...applied, compactHidden: true });
        present(h.commands[0])({ ok: true, state: applied, written: true });

        await vi.waitFor(() => expect(s.state.value.compactHidden).toBe(true));
        expect(s.state.value.criteria).toEqual({ "kind:video": "only" });
        s.dispose();
      } finally {
        h.restore();
      }
    });

    it("reads authority again when the awaited echo never arrives", async () => {
      vi.useFakeTimers();
      const h = workerHarness();
      try {
        const s = createFilterStore({ navLanguages: ["en"] });
        s.cycle("kind:video");
        const applied = s.state.value;
        await vi.waitFor(() => expect(h.commands).toHaveLength(1));
        present(h.commands[0])({ ok: true, state: applied, written: true });
        await settle();
        expect(s.state.value).toEqual(applied);

        // The fan-out is best effort: this tab never sees the echo for `applied`.
        const external = { ...applied, criteria: {}, compactHidden: true };
        h.emit(external);
        await vi.advanceTimersByTimeAsync(FILTER_ECHO_GRACE_MS);
        expect(h.reads).toHaveLength(1);
        present(h.reads[0])({ ok: true, state: external });

        await vi.waitFor(() => expect(s.state.value.compactHidden).toBe(true));
        expect(s.state.value.criteria).toEqual({});
        s.dispose();
      } finally {
        h.restore();
        vi.useRealTimers();
      }
    });

    it("keeps an external change seen while a command that wrote nothing was pending (#100)", async () => {
      vi.useFakeTimers();
      const h = workerHarness();
      try {
        const s = createFilterStore({ navLanguages: ["en"] });
        const before = s.state.value;
        s.setCompactHidden(true);
        await vi.waitFor(() => expect(h.commands).toHaveLength(1));

        const external = { ...before, enabled: true };
        h.emit(external);
        present(h.commands[0])({ ok: true, state: before, written: false });
        await settle();
        await vi.advanceTimersByTimeAsync(FILTER_ECHO_GRACE_MS);
        await settle();

        expect(s.state.value).toEqual(external);
        expect(h.reads).toHaveLength(0);
        s.dispose();
      } finally {
        h.restore();
        vi.useRealTimers();
      }
    });

    it("never rolls a failed command back to a reconcile read that ended after a newer event (#101)", async () => {
      vi.useFakeTimers();
      const h = workerHarness();
      try {
        const s = createFilterStore({ navLanguages: ["en"] });
        const before = s.state.value;
        s.cycle("kind:video");
        const optimistic = s.state.value;
        await vi.waitFor(() => expect(h.commands).toHaveLength(1));
        const applied = { ...optimistic, compactHidden: true };
        present(h.commands[0])({ ok: true, state: applied, written: true });
        await settle();

        h.emit({ ...before, compactHidden: true });
        await vi.advanceTimersByTimeAsync(FILTER_ECHO_GRACE_MS);
        await settle();
        expect(h.reads).toHaveLength(1);

        h.emit(applied);
        const cleared = { ...applied, criteria: {} };
        h.emit(cleared);
        present(h.reads[0])({ ok: true, state: applied });
        await settle();
        expect(s.state.value).toEqual(cleared);

        s.cycle("kind:video");
        await vi.waitFor(() => expect(h.commands).toHaveLength(2));
        present(h.commands[1])({ ok: false, error: "offline" });
        await settle();

        expect(s.state.value).toEqual(cleared);
        s.dispose();
      } finally {
        h.restore();
        vi.useRealTimers();
      }
    });

    it("never rolls a failed command back to a load read that ended after a newer event (#101)", async () => {
      const h = workerHarness();
      try {
        const s = createFilterStore({ navLanguages: ["en"] });
        const before = s.state.value;
        const loading = s.load();
        await vi.waitFor(() => expect(h.reads).toHaveLength(1));

        const external = { ...before, compactHidden: true };
        h.emit(external);
        present(h.reads[0])({ ok: true, state: before });
        await loading;
        expect(s.state.value).toEqual(external);

        s.cycle("kind:video");
        await vi.waitFor(() => expect(h.commands).toHaveLength(1));
        present(h.commands[0])({ ok: false, error: "offline" });
        await settle();

        expect(s.state.value).toEqual(external);
        s.dispose();
      } finally {
        h.restore();
      }
    });
  });

  it("normalizes long BCP-47 language tags before sending a worker command", async () => {
    const previous = globalThis.chrome;
    let authority = defaultFilterState([]);
    const sendMessage = vi.fn((request: unknown) => {
      const command = commandOf(request);
      if (command) authority = applyFilterCommand(authority, command);
      return Promise.resolve({ ok: true, state: authority, written: true });
    });
    installGlobal("chrome", { ...previous, runtime: { sendMessage } });

    try {
      const s = createFilterStore({ navLanguages: [] });
      s.setMyLanguages(["en-x-abcdefgh-ijklmnop-qrstuvwx-yzabcdef"]);

      expect(s.state.value.myLanguages).toEqual(["en"]);
      await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
      expect(sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          command: { type: "set-my-languages", languages: ["en"] },
        }),
      );
      expect(authority.myLanguages).toEqual(["en"]);
    } finally {
      globalThis.chrome = previous;
    }
  });

  it("cycles a criterion off → only → hide → off", () => {
    const s = createFilterStore({ navLanguages: ["en-US"] });
    expect(s.state.value.criteria["kind:video"]).toBeUndefined();
    s.cycle("kind:video");
    expect(s.state.value.criteria["kind:video"]).toBe("only");
    s.cycle("kind:video");
    expect(s.state.value.criteria["kind:video"]).toBe("hide");
    s.cycle("kind:video");
    expect(s.state.value.criteria["kind:video"]).toBeUndefined();
  });

  it("defaults to a no-op with languages seeded from navLanguages", () => {
    const s = createFilterStore({ navLanguages: ["ja-JP", "en-US"] });
    expect(s.state.value).toEqual({
      enabled: true,
      criteria: {},
      onlyMyLanguages: false,
      myLanguages: ["ja", "en"],
      linkRules: [],
      presets: [],
      compactHidden: false,
      scopeBindings: {},
    });
  });

  it("round-trips through storage.sync", async () => {
    const a = createFilterStore({ navLanguages: ["en-US"] });
    a.setOnlyMyLanguages(true);
    a.setMyLanguages(["ja-JP", "en"]);
    a.setLinkRules([{ host: "lemmy.world", dest: "reddit" }]);
    a.cycle("kind:video"); // only
    a.cycle("kind:video"); // hide
    await tick(); // same-context storage writes are serialized

    const b = createFilterStore({ navLanguages: ["fr"] });
    await b.load();
    expect(b.state.value).toEqual({
      enabled: true,
      criteria: { "kind:video": "hide" },
      onlyMyLanguages: true,
      myLanguages: ["ja", "en"],
      linkRules: [{ host: "lemmy.world", dest: "reddit" }],
      presets: [],
      compactHidden: false,
      scopeBindings: {},
    });
  });

  it("reveal is transient: any selection edit resumes filtering, and it never persists", async () => {
    const a = createFilterStore({ navLanguages: ["en"] });
    a.setRevealed(true);
    expect(a.revealed.value).toBe(true);
    a.cycle("kind:video"); // editing the selection ends the peek
    expect(a.revealed.value).toBe(false);

    a.setRevealed(true);
    const b = createFilterStore({ navLanguages: ["en"] });
    await b.load();
    expect(b.revealed.value).toBe(false); // not written to storage.sync
  });

  it("show-all cannot reveal while the filter is disabled (stays coherent)", () => {
    const s = createFilterStore({ navLanguages: ["en"] });
    s.setEnabled(false);
    s.setRevealed(true); // e.g. palette "disable filter" then "show all hidden"
    expect(s.revealed.value).toBe(false);
  });

  it("compactHidden defaults off, persists, and is not a peek (keeps reveal)", async () => {
    const a = createFilterStore({ navLanguages: ["en"] });
    expect(a.state.value.compactHidden).toBe(false);
    a.setRevealed(true);
    a.setCompactHidden(true); // a display pref — must not end the peek
    expect(a.state.value.compactHidden).toBe(true);
    expect(a.revealed.value).toBe(true);

    const b = createFilterStore({ navLanguages: ["fr"] });
    await b.load();
    expect(b.state.value.compactHidden).toBe(true); // synced via storage.sync
  });

  it("adopts an external compactHidden change live via the storage.onChanged bridge", () => {
    // The shared chrome mock has no onChanged (watchStorageKey is a no-op there);
    // install a minimal one so the cross-context bridge can be driven, then restore.
    const bridge = installOnChanged();
    try {
      const s = createFilterStore({ navLanguages: ["en"] });
      expect(s.state.value.compactHidden).toBe(false);
      // Another context (the popup) writes compactHidden: true.
      bridge.emit(STORAGE_KEYS.filter, { compactHidden: true });
      expect(s.state.value.compactHidden).toBe(true);
    } finally {
      bridge.restore();
    }
  });

  it.each([
    ["enabled", { enabled: false }],
    ["criteria", { criteria: { "kind:video": "hide" } }],
    ["onlyMyLanguages", { onlyMyLanguages: true }],
    ["myLanguages", { myLanguages: ["ja"] }],
    ["linkRules", { linkRules: [{ host: "lemmy.world", dest: "reddit" }] }],
  ])("ends reveal for an external %s change", (_field, patch) => {
    const bridge = installOnChanged();
    try {
      const s = createFilterStore({ navLanguages: ["en"] });
      s.setRevealed(true);
      bridge.emit(STORAGE_KEYS.filter, { ...s.state.value, ...patch });
      expect(s.revealed.value).toBe(false);
    } finally {
      bridge.restore();
    }
  });

  it("keeps reveal for external compact or preset-only changes", () => {
    const bridge = installOnChanged();
    try {
      const s = createFilterStore({ navLanguages: ["en"] });
      s.setRevealed(true);
      bridge.emit(STORAGE_KEYS.filter, { ...s.state.value, compactHidden: true });
      expect(s.revealed.value).toBe(true);
      bridge.emit(STORAGE_KEYS.filter, {
        ...s.state.value,
        presets: [
          { id: "p1", name: "Quiet", criteria: {}, onlyMyLanguages: false, myLanguages: ["en"] },
        ],
      });
      expect(s.revealed.value).toBe(true);
    } finally {
      bridge.restore();
    }
  });

  it("ends reveal when an external selection changes without changing its item counts", () => {
    const bridge = installOnChanged();
    try {
      const s = createFilterStore({ navLanguages: ["en"] });
      s.setMode("kind:video", "only");
      s.setLinkRules([{ host: "example.com", dest: "reddit" }]);
      s.setRevealed(true);

      bridge.emit(STORAGE_KEYS.filter, {
        ...s.state.value,
        criteria: { "kind:photo": "only" },
        linkRules: [{ host: "example.org", dest: "hn" }],
      });

      expect(s.revealed.value).toBe(false);

      s.setRevealed(true);
      const beforeLinkChange = s.state.value;
      bridge.emit(
        STORAGE_KEYS.filter,
        {
          ...beforeLinkChange,
          linkRules: [{ host: "example.net", dest: "youtube" }],
        },
        "sync",
        beforeLinkChange,
      );
      expect(s.revealed.value).toBe(false);

      s.setRevealed(true);
      const beforeDestinationChange = s.state.value;
      bridge.emit(
        STORAGE_KEYS.filter,
        {
          ...beforeDestinationChange,
          linkRules: [{ host: "example.net", dest: "mastodon" }],
        },
        "sync",
        beforeDestinationChange,
      );
      expect(s.revealed.value).toBe(false);
    } finally {
      bridge.restore();
    }
  });

  it("ends reveal for an external link rule that changes only its destination", () => {
    const bridge = installOnChanged();
    try {
      const s = createFilterStore({ navLanguages: ["en"] });
      // Seed state.value so the incoming change shares its host — this forces
      // selectionChanged past the host comparison into the destination check.
      s.setLinkRules([{ host: "example.com", dest: "reddit" }]);
      s.setRevealed(true);
      const before = s.state.value;
      bridge.emit(
        STORAGE_KEYS.filter,
        { ...before, linkRules: [{ host: "example.com", dest: "hn" }] },
        "sync",
        before,
      );
      expect(s.revealed.value).toBe(false);
    } finally {
      bridge.restore();
    }
  });

  it("saves, applies, renames, and deletes presets", () => {
    const s = createFilterStore({ navLanguages: ["en"] });
    s.cycle("kind:video"); // only
    s.setOnlyMyLanguages(true);
    s.setMyLanguages(["ja-JP"]);
    const id = s.savePreset("Quiet");
    expect(s.state.value.presets).toHaveLength(1);
    expect(s.state.value.presets[0]).toMatchObject({
      id,
      name: "Quiet",
      criteria: { "kind:video": "only" },
      onlyMyLanguages: true,
      myLanguages: ["ja"],
    });

    // Mutate away from the snapshot, then apply it back.
    s.setMode("kind:video", "off");
    s.setOnlyMyLanguages(false);
    s.setMyLanguages(["fr"]);
    s.applyPreset(id);
    expect(s.state.value.criteria).toEqual({ "kind:video": "only" });
    expect(s.state.value.onlyMyLanguages).toBe(true);
    expect(s.state.value.myLanguages).toEqual(["ja"]);

    // A second preset proves renamePreset leaves non-matching presets untouched.
    const other = s.savePreset("Other");
    s.renamePreset(id, "Calm");
    const byId = Object.fromEntries(s.state.value.presets.map((p) => [p.id, p.name]));
    expect(byId[id]).toBe("Calm");
    expect(byId[other]).toBe("Other");

    s.deletePreset(id);
    s.deletePreset(other);
    expect(s.state.value.presets).toEqual([]);
  });

  it("seeds myLanguages from navigator.languages when navLanguages is omitted", () => {
    const original = navigator.languages;
    Object.defineProperty(navigator, "languages", {
      configurable: true,
      get: () => ["pt-BR", "en-US"],
    });
    try {
      const s = createFilterStore(); // no navLanguages → falls back to navigator.languages
      expect(s.state.value.myLanguages).toEqual(["pt", "en"]);
    } finally {
      Object.defineProperty(navigator, "languages", {
        configurable: true,
        get: () => original,
      });
    }
  });

  it("seeds no languages when navigator is unavailable and navLanguages is omitted", () => {
    vi.stubGlobal("navigator", undefined); // typeof navigator === "undefined" → []
    try {
      const s = createFilterStore();
      expect(s.state.value.myLanguages).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("the storage bridge ignores the echo of our own write (identical value)", () => {
    const bridge = installOnChanged();
    try {
      const s = createFilterStore({ navLanguages: ["en"] });
      s.setEnabled(false); // a local write updates lastSerialized
      const snapshot = s.state.value;
      // The same write echoes back from chrome.storage.onChanged → must be ignored.
      bridge.emit(STORAGE_KEYS.filter, snapshot);
      expect(s.state.value).toBe(snapshot); // identity unchanged: early return hit
    } finally {
      bridge.restore();
    }
  });

  it("applyPreset is a no-op for an unknown id", () => {
    const s = createFilterStore({ navLanguages: ["en"] });
    s.applyPreset("missing"); // early return — no throw, no change
    expect(s.state.value.presets).toEqual([]);
    expect(s.state.value.criteria).toEqual({});
  });

  it("applyPreset without a captured myLanguages leaves the live languages untouched", async () => {
    const storage: StorageLike = {
      get: async () => ({
        [STORAGE_KEYS.filter]: {
          presets: [
            {
              id: "P1",
              name: "Legacy",
              criteria: { "kind:video": "hide" },
              onlyMyLanguages: true,
              // myLanguages intentionally absent (older persisted preset)
            },
          ],
        },
      }),
      set: async () => {},
    };
    const s = createFilterStore({ storage, navLanguages: ["en"] });
    await s.load();
    s.setMyLanguages(["it"]);
    s.applyPreset("P1");
    expect(s.state.value.criteria).toEqual({ "kind:video": "hide" });
    expect(s.state.value.onlyMyLanguages).toBe(true);
    expect(s.state.value.myLanguages).toEqual(["it"]); // not overwritten
  });

  it("the storage bridge resets to defaults when the external value is cleared", () => {
    const bridge = installOnChanged();
    try {
      const s = createFilterStore({ navLanguages: ["en"] });
      s.cycle("kind:video");
      expect(s.state.value.criteria["kind:video"]).toBe("only");
      // Another context clears the key (newValue undefined) → reset to defaults.
      bridge.emit(STORAGE_KEYS.filter, undefined, "sync", s.state.value);
      expect(s.state.value.criteria).toEqual({});
    } finally {
      bridge.restore();
    }
  });

  it("restore replaces the whole state and persists it (powers conducted undo)", async () => {
    const a = createFilterStore({ navLanguages: ["en"] });
    a.cycle("kind:video"); // only
    const snapshot = a.state.value;
    a.cycle("kind:video"); // hide — moves away from the snapshot
    a.restore(snapshot);
    expect(a.state.value).toEqual(snapshot);
    // Persisted: a fresh store loads the restored config.
    await tick();
    const b = createFilterStore({ navLanguages: ["fr"] });
    await b.load();
    expect(b.state.value.criteria["kind:video"]).toBe("only");
  });

  it("restore ends a 'show all' peek, like every other selection edit (undo must be visible)", () => {
    const s = createFilterStore({ navLanguages: ["en"] });
    s.cycle("kind:video"); // the command undo will revert
    const snapshot = s.state.value;
    s.cycle("kind:video");
    s.setRevealed(true); // transient peek — doesn't change state, doesn't re-arm undo
    s.restore(snapshot); // Z
    expect(s.revealed.value).toBe(false); // …or the timeline would visibly not change
    expect(s.state.value).toEqual(snapshot);
  });

  it("falls back to safe defaults when storage rejects, never throws", async () => {
    const broken: StorageLike = {
      get: () => Promise.reject(new Error("boom")),
      set: () => Promise.reject(new Error("boom")),
    };
    const s = createFilterStore({ storage: broken, navLanguages: ["ja"] });
    s.setEnabled(false); // persist rejects internally — must not throw
    await expect(s.load()).resolves.toBeUndefined();
    expect(s.state.value.myLanguages).toEqual(["ja"]);
  });

  it("restores the signal after one failed optimistic write", async () => {
    let rejectWrite!: (reason: Error) => void;
    const write = new Promise<void>((_, reject) => {
      rejectWrite = reject;
    });
    const storage: StorageLike = {
      get: async () => ({}),
      set: () => write,
    };
    const s = createFilterStore({ storage, navLanguages: ["en"] });
    const previous = s.state.value;
    s.setEnabled(false);
    rejectWrite(new Error("boom"));
    await tick();
    expect(s.state.value).toEqual(previous);
    expect(s.state.value.enabled).toBe(true);
  });

  it("keeps a newer successful write when an older write fails", async () => {
    let rejectFirst!: (reason: Error) => void;
    let calls = 0;
    const storage: StorageLike = {
      get: async () => ({}),
      set: () => {
        calls += 1;
        if (calls === 1)
          return new Promise<void>((_, reject) => {
            rejectFirst = reject;
          });
        return Promise.resolve();
      },
    };
    const s = createFilterStore({ storage, navLanguages: ["en"] });
    s.setEnabled(false);
    s.setOnlyMyLanguages(true);
    const newer = s.state.value;
    rejectFirst(new Error("old write failed"));
    await tick();
    expect(s.state.value).toBe(newer);
    expect(s.state.value).toMatchObject({ enabled: false, onlyMyLanguages: true });
  });

  it("normalizes persisted Filter state and strips invalid nested records", () => {
    const defaults = {
      enabled: true,
      criteria: {},
      onlyMyLanguages: false,
      myLanguages: ["en"],
      linkRules: [],
      presets: [],
      compactHidden: false,
      scopeBindings: {},
    };
    expect(
      normalizeFilterState(
        {
          enabled: "false",
          criteria: { "kind:video": "hide", "kind:photo": "off", unknown: "only" },
          onlyMyLanguages: 1,
          myLanguages: ["ja-JP", 4, "EN", ""],
          linkRules: [
            { host: "lemmy.world", dest: "reddit", extra: true },
            { host: "bad.example", dest: "unknown" },
          ],
          presets: [
            {
              id: "p1",
              name: "Quiet",
              criteria: { "kind:video": "only", unknown: "hide" },
              onlyMyLanguages: true,
              myLanguages: ["fr-FR", 1],
              extra: true,
            },
            { id: 1, name: "bad", criteria: {}, onlyMyLanguages: false },
          ],
          compactHidden: "yes",
          extra: true,
        },
        defaults,
      ),
    ).toEqual({
      enabled: true,
      criteria: { "kind:video": "hide" },
      onlyMyLanguages: false,
      myLanguages: ["ja", "en"],
      linkRules: [{ host: "lemmy.world", dest: "reddit" }],
      presets: [
        {
          id: "p1",
          name: "Quiet",
          criteria: { "kind:video": "only" },
          onlyMyLanguages: true,
          myLanguages: ["fr"],
        },
      ],
      compactHidden: false,
      scopeBindings: {},
    });
  });

  it("normalizes a non-record filter blob and non-record criteria", () => {
    const defaults = {
      enabled: true,
      criteria: {},
      onlyMyLanguages: false,
      myLanguages: ["en"],
      linkRules: [],
      presets: [],
      compactHidden: false,
      scopeBindings: {},
    };

    expect(normalizeFilterState(null, defaults)).toEqual(defaults);
    expect(normalizeFilterState({ criteria: null }, defaults).criteria).toEqual({});
  });

  it("normalizes corrupt hydrate and failed-write cache adoption", async () => {
    const corrupt = {
      enabled: "no",
      criteria: { "kind:video": "hide", invalid: "only" },
      onlyMyLanguages: "yes",
      myLanguages: ["ja-JP", 1],
      linkRules: [{ host: "bad.example", dest: "invalid" }],
      presets: [{ id: "bad", name: "Bad", criteria: [], onlyMyLanguages: false }],
      compactHidden: 1,
      extra: true,
    };
    const storage: StorageLike = {
      get: async () => ({ [STORAGE_KEYS.filter]: corrupt }),
      set: () => Promise.reject(new Error("boom")),
    };
    const s = createFilterStore({ storage, navLanguages: ["en"] });
    await s.load();
    expect(s.state.value).toEqual({
      enabled: true,
      criteria: { "kind:video": "hide" },
      onlyMyLanguages: false,
      myLanguages: ["ja"],
      linkRules: [],
      presets: [],
      compactHidden: false,
      scopeBindings: {},
    });

    s.setEnabled(false);
    await tick();
    expect(s.state.value).toEqual({
      enabled: true,
      criteria: { "kind:video": "hide" },
      onlyMyLanguages: false,
      myLanguages: ["ja"],
      linkRules: [],
      presets: [],
      compactHidden: false,
      scopeBindings: {},
    });
  });

  it("normalizes corrupt external changes and stops them after dispose", () => {
    const bridge = installOnChanged();
    try {
      const s = createFilterStore({ navLanguages: ["en"] });
      bridge.emit(STORAGE_KEYS.filter, {
        enabled: false,
        criteria: { "kind:video": "only", unknown: "hide" },
        onlyMyLanguages: true,
        myLanguages: ["fr-FR", false],
        linkRules: [{ host: "lobste.rs", dest: "hn", ignored: true }],
        presets: [],
        compactHidden: true,
      });
      expect(s.state.value).toEqual({
        enabled: false,
        criteria: { "kind:video": "only" },
        onlyMyLanguages: true,
        myLanguages: ["fr"],
        linkRules: [{ host: "lobste.rs", dest: "hn" }],
        presets: [],
        compactHidden: true,
        scopeBindings: {},
      });

      s.dispose();
      s.dispose();
      bridge.emit(STORAGE_KEYS.filter, { enabled: true });
      expect(s.state.value.enabled).toBe(false);
    } finally {
      bridge.restore();
    }
  });

  it("normalizes restore input before persisting it", () => {
    const s = createFilterStore({ navLanguages: ["en"] });
    Reflect.apply(s.restore, s, [{ enabled: "false", criteria: { unknown: "only" } }]);
    expect(s.state.value).toEqual({
      enabled: true,
      criteria: {},
      onlyMyLanguages: false,
      myLanguages: ["en"],
      linkRules: [],
      presets: [],
      compactHidden: false,
      scopeBindings: {},
    });
  });
  it("keeps the optimistic state object when the worker reply is equal", async () => {
    const previous = globalThis.chrome;
    let resolveReply!: (value: unknown) => void;
    const sendMessage = vi.fn(
      () =>
        new Promise<unknown>((resolve) => {
          resolveReply = resolve;
        }),
    );
    installGlobal("chrome", { ...previous, runtime: { sendMessage } });

    try {
      const s = createFilterStore({ navLanguages: ["en"] });
      s.cycle("kind:video");
      const optimistic = s.state.value;
      await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
      resolveReply({ ok: true, state: structuredClone(optimistic), written: true });
      await settle();
      expect(s.state.value).toBe(optimistic);
    } finally {
      globalThis.chrome = previous;
    }
  });

  it("keeps the current state object when a storage echo is equal", () => {
    const previous = globalThis.chrome;
    let listener: ((message: unknown, sender: chrome.runtime.MessageSender) => void) | undefined;
    installGlobal("chrome", {
      ...previous,
      runtime: {
        id: "extension-id",
        sendMessage: async () => ({ ok: true, state: defaultFilterState(["en"]), written: true }),
        getManifest: () => ({ background: { service_worker: "worker.js" } }),
        getURL: (path: string) => `chrome-extension://extension-id/${path}`,
        onMessage: {
          addListener: (next: typeof listener) => {
            listener = next;
          },
          removeListener: vi.fn(),
        },
      },
    });

    try {
      const s = createFilterStore({ navLanguages: ["en"] });
      const before = s.state.value;
      listener?.(
        {
          type: "lasso:storage-changed",
          area: "sync",
          key: STORAGE_KEYS.filter,
          oldValue: before,
          newValue: structuredClone(before),
        },
        {
          id: "extension-id",
          url: "chrome-extension://extension-id/worker.js",
          origin: "chrome-extension://extension-id",
        },
      );
      expect(s.state.value).toBe(before);
      s.dispose();
    } finally {
      globalThis.chrome = previous;
    }
  });

  it("skips storage writes on no-op mutations and persists sparse state on real edits", async () => {
    const stored: Record<string, unknown> = {};
    const set = vi.fn(async (items: Record<string, unknown>) => {
      Object.assign(stored, items);
    });
    const storage: StorageLike = {
      get: async () => ({ ...stored }),
      set,
    };
    const s = createFilterStore({ storage, navLanguages: ["en-US"] });
    await s.load();

    s.setRevealed(true);
    s.setEnabled(true);
    expect(s.revealed.value).toBe(false);
    s.setCompactHidden(false);
    s.setOnlyMyLanguages(false);
    s.restore({ ...s.state.value });
    await tick();
    expect(set).not.toHaveBeenCalled();

    s.setMode("kind:photo", "only");
    s.setMode("kind:photo", "only");
    await tick();
    expect(set).toHaveBeenCalledTimes(1);
    expect(stored[STORAGE_KEYS.filter]).toEqual({ criteria: { "kind:photo": "only" } });
  });

  it("skips worker sendMessage on no-op commands", async () => {
    const previous = globalThis.chrome;
    const sendMessage = vi.fn(async () => ({ ok: true, state: defaultFilterState(["en"]) }));
    installGlobal("chrome", { ...previous, runtime: { sendMessage } });
    try {
      const s = createFilterStore({ navLanguages: ["en"] });
      s.setEnabled(true);
      s.setCompactHidden(false);
      s.clearActive();
      s.restore({ ...s.state.value });
      await tick();
      expect(sendMessage).not.toHaveBeenCalled();
    } finally {
      globalThis.chrome = previous;
    }
  });

  it("clearActive resets multiple criteria and onlyMyLanguages in one atomic signal notification and persistence write", async () => {
    const stored: Record<string, unknown> = {};
    const set = vi.fn(async (items: Record<string, unknown>) => {
      Object.assign(stored, items);
    });
    const storage: StorageLike = {
      get: async () => ({ ...stored }),
      set,
    };
    const s = createFilterStore({ storage, navLanguages: ["en"] });
    await s.load();

    s.setMode("kind:video", "hide");
    s.setMode("kind:photo", "only");
    s.setMode("kind:link", "hide");
    s.setOnlyMyLanguages(true);
    s.setMyLanguages(["ja", "en"]);
    s.setLinkRules([{ host: "lemmy.world", dest: "reddit" }]);
    const presetId = s.savePreset("Reading");
    s.bindScope("home", presetId);
    s.setCompactHidden(true);
    s.setRevealed(true);
    s.setEnabled(false);
    await tick();

    set.mockClear();
    let notifications = 0;
    const unsubscribe = s.state.subscribe(() => {
      notifications += 1;
    });
    // Preact signals invoke subscribers immediately on registration; discount that initial call.
    notifications = 0;

    s.clearActive();
    await tick();

    expect(notifications).toBe(1);
    expect(set).toHaveBeenCalledTimes(1);
    expect(s.state.value).toEqual({
      enabled: false,
      criteria: {},
      onlyMyLanguages: false,
      myLanguages: ["ja", "en"],
      linkRules: [{ host: "lemmy.world", dest: "reddit" }],
      presets: s.state.value.presets,
      compactHidden: true,
      scopeBindings: { home: presetId },
    });
    expect(s.state.value.presets).toHaveLength(1);

    // Calling clearActive again when already clear is a no-op (0 notifications, 0 writes).
    set.mockClear();
    notifications = 0;
    const beforeNoop = s.state.value;
    s.clearActive();
    await tick();
    expect(s.state.value).toBe(beforeNoop);
    expect(notifications).toBe(0);
    expect(set).not.toHaveBeenCalled();

    // Ending a peek when clearing active filters while enabled.
    s.setEnabled(true);
    s.setMode("kind:video", "hide");
    s.setRevealed(true);
    expect(s.revealed.value).toBe(true);
    s.clearActive();
    expect(s.revealed.value).toBe(false);

    unsubscribe();
    s.dispose();
  });

  it("clearActive sends a single clear-active command through the worker transport", async () => {
    const previous = globalThis.chrome;
    let authority = defaultFilterState(["en"]);
    const sendMessage = vi.fn((request: unknown) => {
      const command = commandOf(request);
      if (command) authority = applyFilterCommand(authority, command);
      return Promise.resolve({ ok: true, state: authority, written: true });
    });
    installGlobal("chrome", { ...previous, runtime: { sendMessage } });

    try {
      const s = createFilterStore({ navLanguages: ["en"] });
      s.setMode("kind:video", "hide");
      s.setMode("kind:photo", "only");
      s.setMode("kind:link", "hide");
      s.setOnlyMyLanguages(true);
      await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(4));

      sendMessage.mockClear();
      let notifications = 0;
      const unsubscribe = s.state.subscribe(() => {
        notifications += 1;
      });
      notifications = 0;

      s.clearActive();
      expect(notifications).toBe(1);
      expect(s.state.value.criteria).toEqual({});
      expect(s.state.value.onlyMyLanguages).toBe(false);
      await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
      expect(sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "lasso:filter",
          operation: "command",
          command: { type: "clear-active" },
        }),
      );
      expect(authority.criteria).toEqual({});
      expect(authority.onlyMyLanguages).toBe(false);

      unsubscribe();
      s.dispose();
    } finally {
      globalThis.chrome = previous;
    }
  });
});
