import { computed, type ReadonlySignal, type Signal, signal } from "@preact/signals-core";

import type { RunningAssign } from "@/core/assign-types";
import type { SelectionStore } from "@/core/selection-store";

export type { RunningAssign } from "@/core/assign-types";

/** Single active true modal: makes dual-modal states unrepresentable. */
export type ActiveModal = "welcome" | "shortcuts" | "picker" | "folder-picker" | null;

/**
 * Writable boolean view over a single {@link ActiveModal} slot. Extends
 * {@link ReadonlySignal} so `useSignalValue` and `.subscribe()` work unchanged,
 * while writing `.value = true` atomically switches to this modal and
 * `.value = false` clears it only when it is currently active.
 */
export interface ModalSlot extends ReadonlySignal<boolean> {
  get value(): boolean;
  set value(open: boolean);
}

/**
 * The content UI's open-surface state and the single deterministic Esc grammar
 * (story beat 6): active modal → review popover → select mode → clear
 * selection. handleEscape returns false when Lasso consumed nothing, so X's own
 * Escape behavior is never shadowed.
 */
/** Viewport position for a caret-anchored picker (story beat 6); null = bottom-center. */
export interface PickerAnchor {
  left: number;
  top: number;
}

export interface AppState {
  /** Single source of truth for the open modal (at most one at a time). */
  activeModal: Signal<ActiveModal>;
  welcomeOpen: ModalSlot;
  shortcutsOpen: ModalSlot;
  pickerOpen: ModalSlot;
  folderPickerOpen: ModalSlot;
  reviewOpen: Signal<boolean>;
  pickerAnchor: Signal<PickerAnchor | null>;
  running: Signal<RunningAssign | null>;
  /** True while a true modal owns Lasso's keyboard commands. */
  modalOpen: () => boolean;
  handleEscape: () => boolean;
}

function createModalSlot(
  activeModal: Signal<ActiveModal>,
  kind: Exclude<ActiveModal, null>,
): ModalSlot {
  const view = computed(() => activeModal.value === kind);
  return {
    brand: view.brand,
    get value(): boolean {
      return view.value;
    },
    set value(open: boolean) {
      if (open) activeModal.value = kind;
      else if (activeModal.peek() === kind) activeModal.value = null;
    },
    peek: view.peek.bind(view),
    subscribe: view.subscribe.bind(view),
    valueOf: view.valueOf.bind(view),
    toString: view.toString.bind(view),
    toJSON: view.toJSON.bind(view),
  };
}

export function createAppState(selection: SelectionStore): AppState {
  const activeModal = signal<ActiveModal>(null);
  const welcomeOpen = createModalSlot(activeModal, "welcome");
  const shortcutsOpen = createModalSlot(activeModal, "shortcuts");
  const pickerOpen = createModalSlot(activeModal, "picker");
  const folderPickerOpen = createModalSlot(activeModal, "folder-picker");
  const reviewOpen = signal(false);
  const pickerAnchor = signal<PickerAnchor | null>(null);
  const running = signal<RunningAssign | null>(null);

  const modalOpen = (): boolean => activeModal.value !== null;

  function handleEscape(): boolean {
    if (activeModal.value !== null) {
      activeModal.value = null;
      return true;
    }
    if (reviewOpen.value) {
      reviewOpen.value = false;
      return true;
    }
    if (selection.selectMode.value) {
      selection.setSelectMode(false); // exiting select mode keeps the selection
      return true;
    }
    if (selection.count.value > 0) {
      selection.clear();
      return true;
    }
    return false;
  }

  return {
    activeModal,
    welcomeOpen,
    shortcutsOpen,
    pickerOpen,
    folderPickerOpen,
    reviewOpen,
    pickerAnchor,
    running,
    modalOpen,
    handleEscape,
  };
}
