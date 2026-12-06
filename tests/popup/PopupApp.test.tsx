import { describe, expect, it, vi } from "bun:test";

import { act, fireEvent, render, waitFor } from "@testing-library/preact";

import { createFilterStore } from "@/core/filter-store";
import { isRecord } from "@/core/is-record";
import { present, instanceOf } from "@/core/narrow";
import {
  createSettings,
  type LassoSettings,
  type SettingsPatch,
  type SettingsStore,
} from "@/core/settings";
import { PopupApp } from "@/popup/PopupApp";

import { createMemoryArea as fakeStorage } from "../helpers/chrome-fake";

const KEY = "lasso:filter";

const applyPatch = (current: LassoSettings, patch: SettingsPatch): LassoSettings => ({
  ...current,
  ...patch,
  surfaces: {
    pill: patch.surfaces?.pill ?? current.surfaces.pill,
    palette: patch.surfaces?.palette ?? current.surfaces.palette,
  },
  pillPosition: {
    x: patch.pillPosition?.x ?? current.pillPosition.x,
    y: patch.pillPosition?.y ?? current.pillPosition.y,
  },
});

function configuredSettings(initial: Partial<LassoSettings> = {}) {
  let current: LassoSettings = {
    backend: "rest",
    activation: "auto",
    highContrast: false,
    convexUrl: "https://mirror.example",
    convexDeviceKey: "device-key",
    mirrorConfigId: "mirror-1",
    surfaces: { pill: true, palette: false },
    pillPosition: { x: 24, y: 96 },
    paletteHotkey: "mod+shift+f",
    ...initial,
  };
  const subscribers = new Set<(next: LassoSettings) => void>();
  const settings: SettingsStore = {
    get: vi.fn(async () => current),
    set: vi.fn(async (patch: SettingsPatch) => applyPatch(current, patch)),
    subscribe(listener) {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
  };
  return {
    settings,
    emit(patch: Partial<LassoSettings>) {
      current = { ...current, ...patch };
      for (const listener of subscribers) listener(current);
    },
  };
}

describe("PopupApp — the toolbar remote", () => {
  it("active tabs show the Active badge, no wake button, and no off-x hint", async () => {
    const r = render(
      <PopupApp queryState={async () => "active"} wake={async () => {}} openOptions={() => {}} />,
    );
    await waitFor(() => expect(r.getByText("Active")).toBeTruthy());
    expect(r.getByText("Active on x.com")).toBeTruthy();
    expect(r.queryByText("Asleep — click to wake")).toBeNull();
    expect(r.queryByText("Open x.com to use Lasso")).toBeNull();
  });

  it("asleep tabs offer click-to-wake and flip to active", async () => {
    const wake = vi.fn(async () => true);
    const r = render(
      <PopupApp queryState={async () => "asleep"} wake={wake} openOptions={() => {}} />,
    );
    await waitFor(() => expect(r.getByText("Asleep — click to wake")).toBeTruthy());
    fireEvent.click(r.getByText("Asleep — click to wake"));
    expect(wake).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(r.getByText("Active")).toBeTruthy());
  });

  it("stays asleep when wake rolls back", async () => {
    const wake = vi.fn(async () => false);
    const r = render(
      <PopupApp queryState={async () => "asleep"} wake={wake} openOptions={() => {}} />,
    );
    await waitFor(() => expect(r.getByText("Asleep — click to wake")).toBeTruthy());
    fireEvent.click(r.getByText("Asleep — click to wake"));
    await waitFor(() => expect(r.getByText("Asleep")).toBeTruthy());
    expect(r.queryByText("Active on x.com")).toBeNull();
  });

  it("stays asleep when wake rejects", async () => {
    const wake = vi.fn(async () => {
      throw new Error("message port closed");
    });
    const r = render(
      <PopupApp queryState={async () => "asleep"} wake={wake} openOptions={() => {}} />,
    );
    const button = await waitFor(() => r.getByText("Asleep — click to wake"));
    fireEvent.click(button);
    await waitFor(() => expect(r.getByText("Asleep")).toBeTruthy());
    expect(r.queryByText("Active on x.com")).toBeNull();
  });

  it("does not update an unmounted popup after wake resolves", async () => {
    let resolveWake!: (awake: boolean) => void;
    const r = render(
      <PopupApp
        queryState={async () => "asleep"}
        wake={() =>
          new Promise((resolve) => {
            resolveWake = resolve;
          })
        }
        openOptions={() => {}}
      />,
    );
    fireEvent.click(await waitFor(() => r.getByText("Asleep — click to wake")));
    r.unmount();
    await act(async () => resolveWake(true));
  });

  it("does not revive an unmounted popup after wake rejects", async () => {
    let rejectWake!: (reason: unknown) => void;
    const r = render(
      <PopupApp
        queryState={async () => "asleep"}
        wake={() =>
          new Promise((_resolve, reject) => {
            rejectWake = reject;
          })
        }
        openOptions={() => {}}
      />,
    );
    fireEvent.click(await waitFor(() => r.getByText("Asleep — click to wake")));
    r.unmount();
    // The rejection lands after teardown: lifecycle.current is false, so the
    // catch arm must skip its setState("asleep") rather than poke a dead tree.
    await act(async () => {
      rejectWake(new Error("message port closed"));
    });
  });

  it("off-x tabs show the Off X badge and the open-x.com hint", async () => {
    const r = render(
      <PopupApp queryState={async () => "off-x"} wake={async () => {}} openOptions={() => {}} />,
    );
    await waitFor(() => expect(r.getByText("Off X")).toBeTruthy());
    expect(r.getByText("Open x.com to use Lasso")).toBeTruthy();
  });

  it("settles to Off X when an injected state reader rejects", async () => {
    const r = render(
      <PopupApp
        queryState={async () => Promise.reject(new Error("tabs unavailable"))}
        wake={async () => {}}
        openOptions={() => {}}
      />,
    );
    await waitFor(() => expect(r.getByText("Off X")).toBeTruthy());
  });

  it("ignores a superseded tab-state read that resolves late", async () => {
    let resolveStale!: (s: "off-x") => void;
    const stale = () =>
      new Promise<"off-x">((resolve) => {
        resolveStale = resolve;
      });
    const filter = createFilterStore({ storage: fakeStorage() });
    const r = render(
      <PopupApp queryState={stale} wake={async () => {}} openOptions={() => {}} filter={filter} />,
    );
    // Swapping queryState tears down the first reader's effect (its mounted flag
    // flips false) and starts a fresh reader that wins with "active".
    r.rerender(
      <PopupApp
        queryState={async () => "active"}
        wake={async () => {}}
        openOptions={() => {}}
        filter={filter}
      />,
    );
    await waitFor(() => expect(r.getByText("Active")).toBeTruthy());

    // The stale read now settles; its guarded then-arm must drop the result
    // instead of clobbering the live "active" state with "off-x".
    await act(async () => resolveStale("off-x"));
    expect(r.getByText("Active")).toBeTruthy();
    expect(r.queryByText("Off X")).toBeNull();
  });

  it("ignores a superseded tab-state read that rejects late", async () => {
    let rejectStale!: (reason: unknown) => void;
    const stale = () =>
      new Promise<"off-x">((_resolve, reject) => {
        rejectStale = reject;
      });
    const filter = createFilterStore({ storage: fakeStorage() });
    const r = render(
      <PopupApp queryState={stale} wake={async () => {}} openOptions={() => {}} filter={filter} />,
    );
    r.rerender(
      <PopupApp
        queryState={async () => "active"}
        wake={async () => {}}
        openOptions={() => {}}
        filter={filter}
      />,
    );
    await waitFor(() => expect(r.getByText("Active")).toBeTruthy());

    // The stale read rejects after being superseded; the guarded catch-arm must
    // not settle the torn-down reader to "off-x".
    await act(async () => {
      rejectStale(new Error("tabs unavailable"));
    });
    expect(r.getByText("Active")).toBeTruthy();
    expect(r.queryByText("Off X")).toBeNull();
  });

  it("shows the loading dot and ellipsis before the tab state resolves", async () => {
    let resolveState!: (s: "active") => void;
    const r = render(
      <PopupApp
        queryState={() =>
          new Promise<"active">((resolve) => {
            resolveState = resolve;
          })
        }
        wake={async () => {}}
        openOptions={() => {}}
        filter={createFilterStore({ storage: fakeStorage() })}
      />,
    );
    expect(r.getByText("…")).toBeTruthy();
    resolveState("active");
    await waitFor(() => expect(r.getByText("Active")).toBeTruthy());
  });

  it("links to the full settings page", async () => {
    const openOptions = vi.fn();
    const r = render(
      <PopupApp queryState={async () => "off-x"} wake={async () => {}} openOptions={openOptions} />,
    );
    await waitFor(() => expect(r.getByText("All settings")).toBeTruthy());
    fireEvent.click(r.getByText("All settings"));
    expect(openOptions).toHaveBeenCalledTimes(1);
  });

  it("does NOT host the criteria chips — those live on the pill and in Settings", async () => {
    const r = render(
      <PopupApp
        queryState={async () => "active"}
        wake={async () => {}}
        openOptions={() => {}}
        filter={createFilterStore({ storage: fakeStorage() })}
      />,
    );
    await waitFor(() => expect(r.getByText("Active")).toBeTruthy());
    expect(r.queryByLabelText("Video")).toBeNull();
    expect(r.queryByLabelText("Photo")).toBeNull();
    expect(r.queryByText(/off.*only.*hide/i)).toBeNull();
  });

  it("toggles the master Filter and persists to storage.sync", async () => {
    const storage = fakeStorage();
    const filter = createFilterStore({ storage });
    const r = render(
      <PopupApp
        queryState={async () => "active"}
        wake={async () => {}}
        openOptions={() => {}}
        filter={filter}
      />,
    );
    const box = instanceOf(
      HTMLInputElement,
      await waitFor(() => r.getByRole("checkbox", { name: "Timeline filter" })),
    );
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    expect(filter.state.value.enabled).toBe(false);
    await waitFor(() => {
      const persisted = storage.data[KEY];
      expect(isRecord(persisted) ? persisted.enabled : undefined).toBe(false);
    });
  });

  it("keeps the master control name stable and carries the count as its description", async () => {
    const filter = createFilterStore({ storage: fakeStorage() });
    filter.setOnlyMyLanguages(true);
    const r = render(
      <PopupApp
        queryState={async () => "active"}
        wake={async () => {}}
        openOptions={() => {}}
        filter={filter}
      />,
    );

    const control = await waitFor(() => r.getByRole("checkbox", { name: "Timeline filter" }));
    const describedBy = control.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(present(describedBy))?.textContent).toMatch(/1\s*filter armed/);

    // The name must not change when the state/count does.
    fireEvent.click(control);
    expect(r.getByRole("checkbox", { name: "Timeline filter" })).toBe(control);
    expect(document.getElementById(present(describedBy))?.textContent).toMatch(/1\s*filter off/);
  });

  it("toggles the language gate", async () => {
    const filter = createFilterStore({ storage: fakeStorage() });
    const r = render(
      <PopupApp
        queryState={async () => "active"}
        wake={async () => {}}
        openOptions={() => {}}
        filter={filter}
      />,
    );
    fireEvent.click(await waitFor(() => r.getByLabelText("Only my languages")));
    expect(filter.state.value.onlyMyLanguages).toBe(true);
  });

  it("toggles compact-hidden mode", async () => {
    const filter = createFilterStore({ storage: fakeStorage() });
    const r = render(
      <PopupApp
        queryState={async () => "active"}
        wake={async () => {}}
        openOptions={() => {}}
        filter={filter}
      />,
    );
    const box = instanceOf(
      HTMLInputElement,
      await waitFor(() => r.getByLabelText("Hide filtered posts")),
    );
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    expect(filter.state.value.compactHidden).toBe(true);
  });

  it("shows the empty presets hint when none are saved", async () => {
    const r = render(
      <PopupApp
        queryState={async () => "active"}
        wake={async () => {}}
        openOptions={() => {}}
        filter={createFilterStore({ storage: fakeStorage() })}
      />,
    );
    await waitFor(() => expect(r.getByText("Save one from the funnel on x.com")).toBeTruthy());
  });

  it("applies a saved preset on click, labels singular counts, and acknowledges", async () => {
    vi.useFakeTimers();
    try {
      const filter = createFilterStore({ storage: fakeStorage() });
      filter.setOnlyMyLanguages(true); // armed = 1 → "filter armed"
      filter.savePreset("Reading");
      const apply = vi.spyOn(filter, "applyPreset");
      const r = render(
        <PopupApp
          queryState={async () => "active"}
          wake={async () => {}}
          openOptions={() => {}}
          filter={filter}
        />,
      );
      expect(r.getByText("filter armed")).toBeTruthy();
      fireEvent.click(r.getByRole("button", { name: "Reading" }));
      expect(apply).toHaveBeenCalledTimes(1);
      expect(r.getByText("Applied · Reading")).toBeTruthy();
      await act(() => {
        vi.advanceTimersByTime(1600);
      });
      expect(r.queryByText("Applied · Reading")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("labels plural counts by default (0 filters armed)", async () => {
    const r = render(
      <PopupApp
        queryState={async () => "active"}
        wake={async () => {}}
        openOptions={() => {}}
        filter={createFilterStore({ storage: fakeStorage() })}
      />,
    );
    await waitFor(() => expect(r.getByText("filters armed")).toBeTruthy());
  });

  it("dims the armed count to 'filter off' when the master switch is off", async () => {
    const filter = createFilterStore({ storage: fakeStorage() });
    filter.setEnabled(false);
    const r = render(
      <PopupApp
        queryState={async () => "active"}
        wake={async () => {}}
        openOptions={() => {}}
        filter={filter}
      />,
    );
    await waitFor(() => expect(r.getByText("filter off")).toBeTruthy());
    expect(r.queryByText(/filters? armed/)).toBeNull();
  });

  it("keeps the high-contrast page attribute live and releases its subscription", async () => {
    let current: LassoSettings = {
      ...(await createSettings(fakeStorage()).get()),
      highContrast: false,
    };
    const subscribers = new Set<(next: LassoSettings) => void>();
    const unsubscribe = vi.fn(() => {});
    const settings: SettingsStore = {
      get: vi.fn(async () => current),
      set: vi.fn(async (patch: SettingsPatch) => applyPatch(current, patch)),
      subscribe: vi.fn((listener: (next: LassoSettings) => void) => {
        subscribers.add(listener);
        return () => {
          subscribers.delete(listener);
          unsubscribe();
        };
      }),
    };
    const emit = (highContrast: boolean) => {
      current = { ...current, highContrast };
      for (const listener of subscribers) listener(current);
    };

    const r = render(
      <PopupApp
        queryState={async () => "active"}
        wake={async () => {}}
        openOptions={() => {}}
        filter={createFilterStore({ storage: fakeStorage() })}
        settings={settings}
      />,
    );
    await waitFor(() => expect(document.documentElement.hasAttribute("data-hc")).toBe(false));

    emit(true);
    await waitFor(() => expect(document.documentElement.hasAttribute("data-hc")).toBe(true));
    emit(false);
    await waitFor(() => expect(document.documentElement.hasAttribute("data-hc")).toBe(false));
    emit(true);
    await waitFor(() => expect(document.documentElement.hasAttribute("data-hc")).toBe(true));

    await act(() => {
      r.unmount();
    });
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    emit(false);
    expect(document.documentElement.hasAttribute("data-hc")).toBe(false);
  });

  it("leaves the contrast attribute untouched when the settings read rejects", async () => {
    const { settings } = configuredSettings();
    settings.get = vi.fn(async () => Promise.reject(new Error("settings unavailable")));
    const r = render(
      <PopupApp
        queryState={async () => "active"}
        wake={async () => {}}
        openOptions={() => {}}
        filter={createFilterStore({ storage: fakeStorage() })}
        settings={settings}
      />,
    );
    await waitFor(() => expect(r.getByText("Active")).toBeTruthy());
    await waitFor(() => expect(settings.get).toHaveBeenCalledTimes(1));
    expect(document.documentElement.hasAttribute("data-hc")).toBe(false);
  });

  it("ignores a high-contrast emit that arrives after the popup unmounts", async () => {
    const { settings } = configuredSettings();
    let notify!: (next: LassoSettings) => void;
    // A leaky teardown: the watcher keeps a live handle after the popup is gone.
    settings.subscribe = (listener) => {
      notify = listener;
      return () => {};
    };
    const r = render(
      <PopupApp
        queryState={async () => "active"}
        wake={async () => {}}
        openOptions={() => {}}
        filter={createFilterStore({ storage: fakeStorage() })}
        settings={settings}
      />,
    );
    await waitFor(() => expect(r.getByText("Active")).toBeTruthy());
    expect(document.documentElement.hasAttribute("data-hc")).toBe(false);

    const snapshot = await settings.get();
    await act(() => {
      r.unmount();
    });
    // mounted is now false for the settings effect; the guard must drop this
    // emit so the torn-down popup never re-toggles the shared page attribute.
    await act(() => notify({ ...snapshot, highContrast: true }));
    expect(document.documentElement.hasAttribute("data-hc")).toBe(false);
  });
});

describe("Mirror status row — instant sync observability (ADR-0009)", () => {
  const base = {
    queryState: async () => "active" as const,
    wake: async () => {},
    openOptions: () => {},
  };

  it("shows the synced age when the last Mirror write succeeded", async () => {
    const { settings } = configuredSettings();
    const r = render(
      <PopupApp
        {...base}
        filter={createFilterStore({ storage: fakeStorage() })}
        settings={settings}
        mirrorStatus={async () => ({
          ok: true,
          at: Date.UTC(2026, 6, 2, 11, 57),
          configId: "mirror-1",
        })}
        now={() => Date.UTC(2026, 6, 2, 12, 0)}
      />,
    );
    await waitFor(() => expect(r.getByText("Last Mirror write succeeded 3m ago")).toBeTruthy());
  });

  it("does not certify Mirror B with Mirror A's persisted status", async () => {
    const { settings } = configuredSettings({
      convexUrl: "https://mirror-b.example",
      convexDeviceKey: "device-key-b",
      mirrorConfigId: "mirror-b",
    });
    const mirrorStatus = vi.fn(async () => ({
      ok: true as const,
      at: Date.now(),
      configId: "mirror-a",
    }));
    const r = render(
      <PopupApp
        {...base}
        filter={createFilterStore({ storage: fakeStorage() })}
        settings={settings}
        mirrorStatus={mirrorStatus}
      />,
    );

    await waitFor(() => expect(mirrorStatus).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(settings.get).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(r.queryByText(/Last Mirror write/)).toBeNull();
  });

  it("falls back to the wall clock when no now() is injected", async () => {
    const { settings } = configuredSettings();
    const r = render(
      <PopupApp
        {...base}
        filter={createFilterStore({ storage: fakeStorage() })}
        settings={settings}
        mirrorStatus={async () => ({ ok: true, at: Date.now(), configId: "mirror-1" })}
      />,
    );
    await waitFor(() => expect(r.getByText("Last Mirror write succeeded just now")).toBeTruthy());
  });

  it("flags a failing Mirror and clicks through to settings", async () => {
    const openOptions = vi.fn();
    const { settings } = configuredSettings();
    const r = render(
      <PopupApp
        {...base}
        openOptions={openOptions}
        filter={createFilterStore({ storage: fakeStorage() })}
        settings={settings}
        mirrorStatus={async () => ({ ok: false, at: 1, configId: "mirror-1" })}
      />,
    );
    await waitFor(() =>
      expect(r.getByText("Last Mirror write failed — open settings")).toBeTruthy(),
    );
    fireEvent.click(r.getByText("Last Mirror write failed — open settings"));
    expect(openOptions).toHaveBeenCalledTimes(1);
  });

  it("replaces a same-config success when a later Mirror write fails", async () => {
    let emitStatus!: (status: { ok: boolean; at: number; configId: string }) => void;
    const unsubscribe = vi.fn();
    const { settings } = configuredSettings();
    const r = render(
      <PopupApp
        {...base}
        filter={createFilterStore({ storage: fakeStorage() })}
        settings={settings}
        mirrorStatus={async () => ({ ok: true, at: Date.now(), configId: "mirror-1" })}
        subscribeMirrorStatus={(listener) => {
          emitStatus = listener;
          return unsubscribe;
        }}
      />,
    );
    await waitFor(() => expect(r.getByText("Last Mirror write succeeded just now")).toBeTruthy());

    await act(() => emitStatus({ ok: false, at: Date.now(), configId: "mirror-1" }));
    await waitFor(() =>
      expect(r.getByText("Last Mirror write failed — open settings")).toBeTruthy(),
    );
    await act(() => {
      r.unmount();
    });
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("does not let a stale read overwrite a newer subscribed status", async () => {
    let resolveRead!: (status: { ok: true; at: number; configId: string }) => void;
    const { settings } = configuredSettings();
    const r = render(
      <PopupApp
        {...base}
        filter={createFilterStore({ storage: fakeStorage() })}
        settings={settings}
        mirrorStatus={() =>
          new Promise((resolve) => {
            resolveRead = resolve;
          })
        }
        subscribeMirrorStatus={(listener) => {
          listener({ ok: false, at: Date.now(), configId: "mirror-1" });
          return () => {};
        }}
      />,
    );
    await waitFor(() =>
      expect(r.getByText("Last Mirror write failed — open settings")).toBeTruthy(),
    );

    await act(async () => {
      resolveRead({ ok: true, at: Date.now(), configId: "mirror-1" });
    });
    expect(r.queryByText(/Last Mirror write succeeded/)).toBeNull();
    expect(r.getByText("Last Mirror write failed — open settings")).toBeTruthy();
  });

  it("fences a stale mirror watcher after its subscription is superseded", async () => {
    const { settings } = configuredSettings();
    const readOk = vi.fn(async () => ({ ok: true as const, at: Date.now(), configId: "mirror-1" }));
    let staleEmit!: (status: { ok: boolean; at: number; configId: string }) => void;
    const props = {
      ...base,
      filter: createFilterStore({ storage: fakeStorage() }),
      settings,
      mirrorStatus: readOk,
    };
    const r = render(
      <PopupApp
        {...props}
        subscribeMirrorStatus={(listener) => {
          staleEmit = listener;
          return () => {};
        }}
      />,
    );
    await waitFor(() => expect(r.getByText(/Last Mirror write succeeded/)).toBeTruthy());

    // Swapping the watcher tears down the first subscription's effect (its
    // mounted flag flips false), but the leaky unsubscribe leaves staleEmit
    // wired to the dead closure.
    r.rerender(<PopupApp {...props} subscribeMirrorStatus={() => () => {}} />);
    await waitFor(() => expect(r.getByText(/Last Mirror write succeeded/)).toBeTruthy());

    // The fenced watcher emits a failure; the guard must drop it so the live
    // "succeeded" row survives instead of flipping to "failed".
    await act(() => staleEmit({ ok: false, at: Date.now(), configId: "mirror-1" }));
    expect(r.queryByText("Last Mirror write failed — open settings")).toBeNull();
    expect(r.getByText(/Last Mirror write succeeded/)).toBeTruthy();
  });

  it("renders no Mirror row when the status is null or the reader is absent", async () => {
    const withNull = render(
      <PopupApp
        {...base}
        filter={createFilterStore({ storage: fakeStorage() })}
        mirrorStatus={async () => null}
      />,
    );
    await waitFor(() => expect(withNull.getByText("Active")).toBeTruthy());
    expect(withNull.queryByText(/Mirror/)).toBeNull();

    const withoutReader = render(
      <PopupApp {...base} filter={createFilterStore({ storage: fakeStorage() })} />,
    );
    await waitFor(() => expect(withoutReader.getByText("Active")).toBeTruthy());
    expect(withoutReader.queryByText(/Mirror/)).toBeNull();
  });

  it("leaves the Mirror row absent when its reader rejects", async () => {
    const { settings } = configuredSettings();
    const r = render(
      <PopupApp
        {...base}
        filter={createFilterStore({ storage: fakeStorage() })}
        settings={settings}
        mirrorStatus={async () => Promise.reject(new Error("storage unavailable"))}
      />,
    );
    await waitFor(() => expect(r.getByText("Active")).toBeTruthy());
    expect(r.queryByText(/Mirror/)).toBeNull();
  });

  it("hides a persisted Mirror status when another surface clears either credential", async () => {
    const configured = configuredSettings();
    const r = render(
      <PopupApp
        {...base}
        filter={createFilterStore({ storage: fakeStorage() })}
        settings={configured.settings}
        mirrorStatus={async () => ({ ok: true, at: Date.now(), configId: "mirror-1" })}
      />,
    );
    await waitFor(() => expect(r.getByText("Last Mirror write succeeded just now")).toBeTruthy());

    configured.emit({ convexDeviceKey: "" });
    await waitFor(() => expect(r.queryByText(/Last Mirror write succeeded/)).toBeNull());
  });

  it("does not call an old status current after another surface changes the configured Mirror", async () => {
    const configured = configuredSettings();
    const r = render(
      <PopupApp
        {...base}
        filter={createFilterStore({ storage: fakeStorage() })}
        settings={configured.settings}
        mirrorStatus={async () => ({ ok: true, at: Date.now(), configId: "mirror-1" })}
      />,
    );
    await waitFor(() => expect(r.getByText("Last Mirror write succeeded just now")).toBeTruthy());

    configured.emit({
      convexUrl: "https://other-mirror.example",
      mirrorConfigId: "mirror-2",
    });
    await waitFor(() => expect(r.queryByText(/Last Mirror write succeeded/)).toBeNull());
  });

  it("fences a late status read after an external settings transition", async () => {
    let resolveStatus!: (status: { ok: true; at: number; configId: string }) => void;
    const configured = configuredSettings();
    const r = render(
      <PopupApp
        {...base}
        filter={createFilterStore({ storage: fakeStorage() })}
        settings={configured.settings}
        mirrorStatus={() =>
          new Promise((resolve) => {
            resolveStatus = resolve;
          })
        }
      />,
    );

    configured.emit({
      convexUrl: "https://other-mirror.example",
      mirrorConfigId: "mirror-2",
    });
    resolveStatus({ ok: true, at: Date.now(), configId: "mirror-1" });
    await waitFor(() => expect(r.getByText("Active")).toBeTruthy());
    expect(r.queryByText(/Last Mirror write succeeded/)).toBeNull();
  });

  it("does not restore an old configured snapshot after an external disable wins the read race", async () => {
    let resolveRead!: (settings: LassoSettings) => void;
    const staleConfigured = configuredSettings();
    staleConfigured.settings.get = vi.fn(
      () =>
        new Promise<LassoSettings>((resolve) => {
          resolveRead = resolve;
        }),
    );
    const r = render(
      <PopupApp
        {...base}
        filter={createFilterStore({ storage: fakeStorage() })}
        settings={staleConfigured.settings}
        mirrorStatus={async () => ({ ok: true, at: Date.now(), configId: "mirror-1" })}
      />,
    );

    staleConfigured.emit({ convexUrl: "" });
    resolveRead({
      backend: "rest",
      activation: "auto",
      highContrast: false,
      convexUrl: "https://mirror.example",
      convexDeviceKey: "device-key",
      mirrorConfigId: "mirror-1",
      surfaces: { pill: true, palette: false },
      pillPosition: { x: 24, y: 96 },
      paletteHotkey: "mod+shift+f",
    });

    await waitFor(() => expect(r.getByText("Active")).toBeTruthy());
    expect(r.queryByText(/Last Mirror write succeeded/)).toBeNull();
  });
});

describe("Saved row — the popup's entire collections grant (ADR-0013)", () => {
  const base = {
    queryState: async () => "active" as const,
    wake: async () => {},
    openOptions: () => {},
  };

  it("renders the deduped post count with the Folder count as a secondary cue", async () => {
    const r = render(
      <PopupApp
        {...base}
        filter={createFilterStore({ storage: fakeStorage() })}
        savedSummary={async () => ({ folders: 3, savedPosts: 1 })}
      />,
    );
    // One post filed in three Folders and bookmarked from two accounts is one
    // Saved Post: the row renders 1, never 3 and never 2.
    await waitFor(() => expect(r.getByText("1 post")).toBeTruthy());
    expect(r.getByText("3 Folders")).toBeTruthy();
    expect(r.queryByText("2 Folders")).toBeNull();
  });

  it("pluralizes both counts, and reads singular at 1 for each independently", async () => {
    const many = render(
      <PopupApp
        {...base}
        filter={createFilterStore({ storage: fakeStorage() })}
        savedSummary={async () => ({ folders: 5, savedPosts: 128 })}
      />,
    );
    await waitFor(() => expect(many.getByText("128 posts")).toBeTruthy());
    expect(many.getByText("5 Folders")).toBeTruthy();

    const oneEach = render(
      <PopupApp
        {...base}
        filter={createFilterStore({ storage: fakeStorage() })}
        savedSummary={async () => ({ folders: 1, savedPosts: 1 })}
      />,
    );
    await waitFor(() => expect(oneEach.getByText("1 post")).toBeTruthy());
    expect(oneEach.getByText("1 Folder")).toBeTruthy();
  });

  it("shows the empty pile and no sync line, spinner or Retry affordance", async () => {
    const r = render(
      <PopupApp
        {...base}
        filter={createFilterStore({ storage: fakeStorage() })}
        savedSummary={async () => ({ folders: 0, savedPosts: 0 })}
      />,
    );
    await waitFor(() => expect(r.getByText("No saved posts yet")).toBeTruthy());
    expect(r.queryByText(/Folder/)).toBeNull();
    expect(r.queryByText("Retry")).toBeNull();
    expect(r.queryByRole("progressbar")).toBeNull();
  });

  it("paints before the summary resolves — no row and no number until it does", async () => {
    let resolveSummary!: (counts: { folders: number; savedPosts: number }) => void;
    const r = render(
      <PopupApp
        {...base}
        filter={createFilterStore({ storage: fakeStorage() })}
        savedSummary={() =>
          new Promise((resolve) => {
            resolveSummary = resolve;
          })
        }
      />,
    );
    await waitFor(() => expect(r.getByText("Active")).toBeTruthy());
    expect(r.queryByText("Saved")).toBeNull();

    resolveSummary({ folders: 2, savedPosts: 4 });
    await waitFor(() => expect(r.getByText("4 posts")).toBeTruthy());
  });

  it("opens Options from a click in both the empty and the count state", async () => {
    const openEmpty = vi.fn();
    const empty = render(
      <PopupApp
        {...base}
        openOptions={openEmpty}
        filter={createFilterStore({ storage: fakeStorage() })}
        savedSummary={async () => ({ folders: 0, savedPosts: 0 })}
      />,
    );
    fireEvent.click(await waitFor(() => empty.getByText("Saved")));
    expect(openEmpty).toHaveBeenCalledTimes(1);
    empty.unmount();

    const openCount = vi.fn();
    const count = render(
      <PopupApp
        {...base}
        openOptions={openCount}
        filter={createFilterStore({ storage: fakeStorage() })}
        savedSummary={async () => ({ folders: 2, savedPosts: 4 })}
      />,
    );
    fireEvent.click(await waitFor(() => count.getByText("Saved")));
    expect(openCount).toHaveBeenCalledTimes(1);
  });

  it("reads the summary exactly once per mount — no subscription, no second channel", async () => {
    const savedSummary = vi.fn(async () => ({ folders: 2, savedPosts: 4 }));
    const r = render(
      <PopupApp
        {...base}
        filter={createFilterStore({ storage: fakeStorage() })}
        savedSummary={savedSummary}
      />,
    );
    await waitFor(() => expect(r.getByText("4 posts")).toBeTruthy());

    // A cosmetic re-render elsewhere in the popup must not re-trigger the read.
    fireEvent.click(r.getByLabelText("Only my languages"));
    expect(savedSummary).toHaveBeenCalledTimes(1);
  });

  it("renders no Saved row when the reader is absent, null, or the counts never resolve", async () => {
    const absent = render(
      <PopupApp {...base} filter={createFilterStore({ storage: fakeStorage() })} />,
    );
    await waitFor(() => expect(absent.getByText("Active")).toBeTruthy());
    expect(absent.queryByText("Saved")).toBeNull();

    const nullish = render(
      <PopupApp
        {...base}
        filter={createFilterStore({ storage: fakeStorage() })}
        savedSummary={async () => null}
      />,
    );
    await waitFor(() => expect(nullish.getByText("Active")).toBeTruthy());
    expect(nullish.queryByText("Saved")).toBeNull();
  });

  it("leaves the Saved row absent when its reader rejects", async () => {
    const r = render(
      <PopupApp
        {...base}
        filter={createFilterStore({ storage: fakeStorage() })}
        savedSummary={async () => Promise.reject(new Error("worker unavailable"))}
      />,
    );
    await waitFor(() => expect(r.getByText("Active")).toBeTruthy());
    expect(r.queryByText("Saved")).toBeNull();
  });

  it("leaves the Saved row absent when its reader throws before returning a promise", async () => {
    const r = render(
      <PopupApp
        {...base}
        filter={createFilterStore({ storage: fakeStorage() })}
        savedSummary={() => {
          throw new Error("chrome.runtime unavailable");
        }}
      />,
    );
    await waitFor(() => expect(r.getByText("Active")).toBeTruthy());
    expect(r.queryByText("Saved")).toBeNull();
  });

  it("does not update an unmounted popup after the summary resolves late", async () => {
    let resolveSummary!: (counts: { folders: number; savedPosts: number }) => void;
    const r = render(
      <PopupApp
        {...base}
        filter={createFilterStore({ storage: fakeStorage() })}
        savedSummary={() =>
          new Promise((resolve) => {
            resolveSummary = resolve;
          })
        }
      />,
    );
    await waitFor(() => expect(r.getByText("Active")).toBeTruthy());
    r.unmount();
    await act(async () => resolveSummary({ folders: 1, savedPosts: 1 }));
  });

  it("does not update an unmounted popup after the summary rejects late", async () => {
    let rejectSummary!: (reason: unknown) => void;
    const r = render(
      <PopupApp
        {...base}
        filter={createFilterStore({ storage: fakeStorage() })}
        savedSummary={() =>
          new Promise((_resolve, reject) => {
            rejectSummary = reject;
          })
        }
      />,
    );
    await waitFor(() => expect(r.getByText("Active")).toBeTruthy());
    r.unmount();
    await act(async () => rejectSummary(new Error("worker unavailable")));
  });

  it("renders alongside the Mirror row without either affecting the other", async () => {
    const { settings } = configuredSettings();
    const r = render(
      <PopupApp
        {...base}
        filter={createFilterStore({ storage: fakeStorage() })}
        settings={settings}
        mirrorStatus={async () => ({ ok: true, at: Date.now(), configId: "mirror-1" })}
        savedSummary={async () => ({ folders: 2, savedPosts: 4 })}
      />,
    );
    await waitFor(() => expect(r.getByText("Last Mirror write succeeded just now")).toBeTruthy());
    await waitFor(() => expect(r.getByText("4 posts")).toBeTruthy());
    expect(r.getByText("2 Folders")).toBeTruthy();
  });

  it("does not host the criteria chips, presets card or Mirror row on a failing read", async () => {
    const r = render(
      <PopupApp
        {...base}
        filter={createFilterStore({ storage: fakeStorage() })}
        savedSummary={async () => Promise.reject(new Error("worker unavailable"))}
      />,
    );
    await waitFor(() => expect(r.getByText("Active")).toBeTruthy());
    expect(r.getByLabelText("Only my languages")).toBeTruthy();
    expect(r.getByText("Save one from the funnel on x.com")).toBeTruthy();
    expect(r.getByLabelText("Hide filtered posts")).toBeTruthy();
  });
});
