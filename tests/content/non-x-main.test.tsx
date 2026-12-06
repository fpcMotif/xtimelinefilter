import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";

import { installGlobal } from "@tests/helpers/fakes";

type WindowEventRecord = {
  type: string;
  listener: EventListenerOrEventListenerObject;
  options: boolean | AddEventListenerOptions | undefined;
};

const registeredWindowListeners: WindowEventRecord[] = [];
let restoreWindowListenerSpy: (() => void) | undefined;

function trackWindowListeners(): void {
  const realAdd = window.addEventListener.bind(window);
  const spy = vi
    .spyOn(window, "addEventListener")
    .mockImplementation(
      (
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: boolean | AddEventListenerOptions,
      ) => {
        if (listener) {
          registeredWindowListeners.push({ type, listener, options });
          realAdd(type, listener, options);
        }
      },
    );
  restoreWindowListenerSpy = () => spy.mockRestore();
}

function cleanupWindowListeners(): void {
  restoreWindowListenerSpy?.();
  restoreWindowListenerSpy = undefined;
  for (const { type, listener, options } of registeredWindowListeners.splice(0)) {
    window.removeEventListener(type, listener, options);
  }
}

function dispatchPageTransition(type: "pagehide" | "pageshow", persisted: boolean): void {
  const event = new Event(type);
  Object.defineProperty(event, "persisted", { value: persisted });
  window.dispatchEvent(event);
}

function addThreadsPost(id: string): HTMLElement {
  const article = document.createElement("article");
  article.innerHTML = `<a href="/@alice/post/${id}">post</a>`;
  article.getBoundingClientRect = (): DOMRect => ({
    x: 0,
    y: 0,
    top: 20,
    bottom: 120,
    left: 10,
    right: 400,
    width: 390,
    height: 100,
    toJSON: () => ({}),
  });
  document.body.appendChild(article);
  return article;
}

describe("non-x-main lifecycle and bfcache restore", () => {
  let previousChrome: typeof chrome;

  beforeEach(() => {
    previousChrome = globalThis.chrome;
    document.body.innerHTML = "";
    Reflect.deleteProperty(window, "__lasso");
    Reflect.deleteProperty(window, "__lassoTestPlatform");
    installGlobal("chrome", {
      ...previousChrome,
      runtime: {
        sendMessage: vi.fn(async () => ({ ok: true, folders: [], holding: [] })),
        onMessage: { addListener: () => {}, removeListener: () => {} },
      },
    });
    trackWindowListeners();
  });

  afterEach(() => {
    dispatchPageTransition("pagehide", false);
    cleanupWindowListeners();
    globalThis.chrome = previousChrome;
    Reflect.deleteProperty(window, "__lasso");
    Reflect.deleteProperty(window, "__lassoTestPlatform");
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("does nothing on non-social hosts when no test platform is set", async () => {
    vi.resetModules();
    await import("@/content/non-x-main");

    expect(Reflect.get(window, "__lasso")).toBeUndefined();
    expect(document.getElementById("lasso-root")).toBeNull();
  });

  it("tears down on pagehide and restores cleanly on bfcache pageshow", async () => {
    Reflect.set(window, "__lassoTestPlatform", "threads");
    addThreadsPost("C9abc123");

    vi.resetModules();
    await import("@/content/non-x-main");

    expect(Reflect.get(window, "__lasso")).toMatchObject({ booted: true, platform: "threads" });
    expect(document.getElementById("lasso-root")).not.toBeNull();

    // Verify keyboard layer is live on initial boot.
    const jInitial = new KeyboardEvent("keydown", { key: "j", cancelable: true });
    document.dispatchEvent(jInitial);
    expect(jInitial.defaultPrevented).toBe(true);

    // Navigating away triggers pagehide -> tears down UI root and keyboard listener.
    dispatchPageTransition("pagehide", true);
    expect(document.getElementById("lasso-root")).toBeNull();

    const jWhileHidden = new KeyboardEvent("keydown", { key: "j", cancelable: true });
    document.dispatchEvent(jWhileHidden);
    expect(jWhileHidden.defaultPrevented).toBe(false);

    // Non-persisted pageshow does not remount.
    dispatchPageTransition("pageshow", false);
    expect(document.getElementById("lasso-root")).toBeNull();

    // BFCache restore (pageshow with persisted: true) remounts UI root and listeners.
    dispatchPageTransition("pageshow", true);
    expect(document.getElementById("lasso-root")).not.toBeNull();

    // Duplicate persisted pageshow is idempotent (only one UI root).
    dispatchPageTransition("pageshow", true);
    expect(document.querySelectorAll("#lasso-root")).toHaveLength(1);

    // Keyboard shortcuts work again after bfcache restore.
    const jRestored = new KeyboardEvent("keydown", { key: "j", cancelable: true });
    document.dispatchEvent(jRestored);
    expect(jRestored.defaultPrevented).toBe(true);

    const kRestored = new KeyboardEvent("keydown", { key: "k", cancelable: true });
    document.dispatchEvent(kRestored);
    expect(kRestored.defaultPrevented).toBe(true);

    // Open and dismiss Folder Picker via keyboard after restore (also exercises anchorFor + mousemove).
    const post = document.querySelector("article");
    post?.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    const altB = new KeyboardEvent("keydown", { key: "b", altKey: true, cancelable: true });
    document.dispatchEvent(altB);
    expect(altB.defaultPrevented).toBe(true);

    const esc = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    document.dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(true);

    // A second pagehide tears down the restored instance too (listener was not once:true).
    dispatchPageTransition("pagehide", true);
    expect(document.getElementById("lasso-root")).toBeNull();

    // Duplicate pagehide is a safe no-op.
    dispatchPageTransition("pagehide", false);
    expect(document.getElementById("lasso-root")).toBeNull();
  });
});
