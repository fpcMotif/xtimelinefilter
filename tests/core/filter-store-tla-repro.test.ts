import { expect, it, vi } from "bun:test";

import { createFilterStore, FILTER_ECHO_GRACE_MS } from "@/core/filter-store";
import { STORAGE_KEYS } from "@/core/storage-keys";

const settle = async () => {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
};

const WORKER = {
  id: "extension-id",
  url: "chrome-extension://extension-id/worker.js",
  origin: "chrome-extension://extension-id",
} as chrome.runtime.MessageSender;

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
  globalThis.chrome = {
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
  } as unknown as typeof chrome;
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
  return { commands, reads, emit, restore: () => (globalThis.chrome = previous) };
}

it("TLA+ trace: a no-op command's reply keeps an external change seen while it was pending", async () => {
  vi.useFakeTimers();
  const h = workerHarness();
  try {
    const s = createFilterStore({ navLanguages: ["en"] });
    const before = s.state.value;
    expect(before.compactHidden).toBe(false);

    s.setCompactHidden(false);
    await vi.waitFor(() => expect(h.commands).toHaveLength(1));

    const external = { ...before, compactHidden: true };
    h.emit(external);
    h.commands[0]!({ ok: true, state: before });
    await settle();

    await vi.advanceTimersByTimeAsync(FILTER_ECHO_GRACE_MS * 2);
    h.reads.forEach((resolve) => resolve({ ok: true, state: external }));
    await settle();

    expect(s.state.value.compactHidden).toBe(true);
    s.dispose();
  } finally {
    h.restore();
    vi.useRealTimers();
  }
});
