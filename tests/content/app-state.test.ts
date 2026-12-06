import { describe, expect, it } from "bun:test";

import { createAppState } from "@/content/app-state";
import { createSelectionStore } from "@/core/selection-store";

const jane = { screenName: "jane" };

describe("createAppState — one deterministic Esc grammar (story beat 6)", () => {
  it("reports when a true modal owns Lasso commands and keeps at most one modal open", () => {
    const app = createAppState(createSelectionStore());
    expect(app.modalOpen()).toBe(false);
    expect(app.activeModal.value).toBeNull();

    app.welcomeOpen.value = true;
    expect(app.modalOpen()).toBe(true);
    expect(app.activeModal.value).toBe("welcome");

    // Opening another modal atomically replaces the previous one — dual-modal is unrepresentable.
    app.shortcutsOpen.value = true;
    expect(app.activeModal.value).toBe("shortcuts");
    expect(app.welcomeOpen.value).toBe(false);
    expect(app.shortcutsOpen.value).toBe(true);
    expect(app.modalOpen()).toBe(true);

    // Clearing a non-active modal slot must not disturb the currently open modal.
    app.welcomeOpen.value = false;
    expect(app.activeModal.value).toBe("shortcuts");
    expect(app.shortcutsOpen.value).toBe(true);

    app.pickerOpen.value = true;
    expect(app.activeModal.value).toBe("picker");
    expect(app.shortcutsOpen.value).toBe(false);
    expect(app.pickerOpen.value).toBe(true);

    app.folderPickerOpen.value = true;
    expect(app.activeModal.value).toBe("folder-picker");
    expect(app.pickerOpen.value).toBe(false);
    expect(app.folderPickerOpen.value).toBe(true);

    app.folderPickerOpen.value = false;
    expect(app.activeModal.value).toBeNull();
    expect(app.modalOpen()).toBe(false);
  });

  it("notifies ModalSlot subscribers when switching modals", () => {
    const app = createAppState(createSelectionStore());
    const seenWelcome: boolean[] = [];
    const seenPicker: boolean[] = [];
    const stopWelcome = app.welcomeOpen.subscribe((v) => seenWelcome.push(v));
    const stopPicker = app.pickerOpen.subscribe((v) => seenPicker.push(v));
    try {
      app.welcomeOpen.value = true;
      app.pickerOpen.value = true;
      app.pickerOpen.value = false;
      expect(seenWelcome).toEqual([false, true, false]);
      expect(seenPicker).toEqual([false, true, false]);
    } finally {
      stopWelcome();
      stopPicker();
    }
  });

  it("Esc unwinds: active modal → review popover → select mode → clear selection", () => {
    const selection = createSelectionStore();
    const app = createAppState(selection);
    selection.add(jane);
    selection.setSelectMode(true);
    app.pickerOpen.value = true;
    app.reviewOpen.value = true;

    expect(app.handleEscape()).toBe(true);
    expect(app.activeModal.value).toBeNull();
    expect(app.pickerOpen.value).toBe(false);

    expect(app.handleEscape()).toBe(true);
    expect(app.reviewOpen.value).toBe(false);

    expect(app.handleEscape()).toBe(true);
    expect(selection.selectMode.value).toBe(false);
    expect(selection.count.value).toBe(1); // exiting select mode keeps the selection

    expect(app.handleEscape()).toBe(true);
    expect(selection.count.value).toBe(0);

    expect(app.handleEscape()).toBe(false); // nothing left — X's own Esc keeps working
  });

  it.each(["welcome", "shortcuts", "picker", "folder-picker"] as const)(
    "Esc closes the active %s modal",
    (modal) => {
      const app = createAppState(createSelectionStore());
      app.activeModal.value = modal;
      expect(app.modalOpen()).toBe(true);
      expect(app.handleEscape()).toBe(true);
      expect(app.activeModal.value).toBeNull();
      expect(app.modalOpen()).toBe(false);
    },
  );
});
