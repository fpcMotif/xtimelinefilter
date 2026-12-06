import { SYNTHETIC_EVENT_FLAG } from "@/content/selectors";
import {
  canonicalCombo,
  combosCollide,
  DEFAULT_KEYMAP,
  matchesComboString,
  validatePaletteHotkey,
  type CommandId,
  type KeyBinding,
} from "@/core/keymap";

export {
  canonicalCombo,
  combosCollide,
  DEFAULT_KEYMAP,
  validatePaletteHotkey,
  type CommandId,
  type KeyBinding,
};

export interface KeyboardSurfaces {
  /** True while a Lasso modal must own modified Lasso keys from its input. */
  modalOpen: () => boolean;
  /** Current palette binding. `null` means the palette is unavailable. */
  paletteHotkey: () => string | null;
  /** Toggle the palette. False leaves the event for X. */
  togglePalette: () => boolean;
}

/**
 * How long a bare `g` arms X's two-key navigation chords (g+h Home, g+s Settings,
 * g+f Drafts, …). While armed, Lasso must not consume the second key — otherwise
 * a capture-phase binding like `s` or `h` would swallow half of X's chord.
 */
export const CHORD_WINDOW_MS = 1000;

/** Double-tap window for `s` then `s` → select-and-add-to-list. */
export const SS_WINDOW_MS = 400;

/** Match a configured combo with the same grammar used by the main keymap. */
export function matchesCombo(e: KeyboardEvent, combo: string): boolean {
  return matchesComboString(eventToCombo(e), combo);
}

/** "KeyN" → "n", "Digit3" → "3" — physical-key fallback for Alt combos. */
function keyFromCode(code: string): string | null {
  const letter = /^Key([A-Z])$/.exec(code)?.[1];
  if (letter) return letter.toLowerCase();
  return /^Digit([0-9])$/.exec(code)?.[1] ?? null;
}

export function eventToCombo(e: KeyboardEvent): string {
  const mods: string[] = [];
  if (e.altKey) mods.push("Alt");
  if (e.ctrlKey) mods.push("Ctrl");
  if (e.metaKey) mods.push("Meta");
  if (e.shiftKey) mods.push("Shift");
  // macOS Option+letter composes a symbol or dead key (Option+N = "˜", Option+M = "µ"),
  // so e.key never matches the binding. Keep layout-aware e.key when it is a plain
  // letter/digit (Windows/Linux Dvorak etc.); fall back to the physical key otherwise.
  const raw = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const key = e.altKey && !/^[a-z0-9]$/.test(raw) ? (keyFromCode(e.code) ?? raw) : raw;
  // A lone Shift is already encoded in the produced character ("?" is Shift+/),
  // so "?" binds as "?", while chords like Alt+Shift+l keep their Shift.
  if (key.length === 1 && mods.length === 1 && mods[0] === "Shift") mods.length = 0;
  return [...mods, key].join("+");
}

export function isTypingTarget(target: EventTarget | null): boolean {
  if (!target) return false;
  if ("isContentEditable" in target && target.isContentEditable === true) return true;
  const tagName = "tagName" in target && typeof target.tagName === "string" ? target.tagName : "";
  if (/^(input|textarea|select)$/i.test(tagName)) return true;
  if (target instanceof Element) {
    if (target.closest('[role="textbox"]') !== null) return true;
    const editableHost = target.closest("[contenteditable]");
    if (
      editableHost !== null &&
      editableHost.getAttribute("contenteditable")?.toLowerCase() !== "false"
    ) {
      return true;
    }
  }
  return false;
}

export interface KeyboardLayerOptions {
  keymap: KeyBinding[];
  /**
   * Returning false means "Lasso had nothing to do" — the event is left for X
   * (e.g. Esc with no Lasso surface open, z with no undo armed).
   */
  run: (command: CommandId) => boolean | void;
  /** Live filter-surface intents. No listener is installed for them. */
  surfaces?: KeyboardSurfaces;
  doc?: Document;
  now?: () => number;
}

/**
 * Capture-phase keydown layer. Only suppresses keys Lasso owns (so X's native
 * shortcuts and typing keep working). j/k are never bound — X's cursor is reused.
 * Bare Alt and unbound Alt+key are never claimed: other extensions may own
 * Alt+hover download; Lasso only acts on its documented keydown chords.
 */
export function installKeyboardLayer(opts: KeyboardLayerOptions): () => void {
  const doc = opts.doc ?? document;
  const now = opts.now ?? Date.now;
  const table = new Map(opts.keymap.map((b) => [canonicalCombo(b.combo), b.command]));
  // X's g-chords (g+h, g+s, g+f, …): a bare `g` arms this window; the next
  // keydown inside it belongs to X, whatever Lasso has bound on it.
  let chordArmedUntil = 0;
  // Double-tap `s`: first toggle-select arms this; a second `s` upgrades to
  // select-and-add-to-list instead of toggling off.
  let selectTapUntil = 0;

  const handler = (e: KeyboardEvent): void => {
    // Lasso's own driver synthesizes Escape to dismiss stuck X menus — that is
    // cleanup aimed at X, not user input for this layer.
    if (Reflect.get(e, SYNTHETIC_EVENT_FLAG) === true) return;
    // composedPath()[0] sees inside open shadow roots (e.g. the ListPicker's filter
    // input), where e.target is retargeted to the shadow host and looks non-editable.
    // No isComposing bail: macOS marks the Option+N dead-key keydown as composing,
    // and IME composition only happens inside editables, which this check covers.
    const target = e.composedPath?.()[0] ?? e.target;
    const typing = isTypingTarget(target);
    const modifiedModalInput = !!(
      typing &&
      opts.surfaces?.modalOpen() &&
      (e.altKey || e.ctrlKey || e.metaKey)
    );
    if (typing && !modifiedModalInput) return;
    const combo = eventToCombo(e);
    if (combo === "g") {
      chordArmedUntil = now() + CHORD_WINDOW_MS;
      selectTapUntil = 0;
      return; // g itself is X's chord prefix — never Lasso's
    }
    const chordPending = now() < chordArmedUntil;
    const xChordOwnsKey = chordPending && !modifiedModalInput;
    chordArmedUntil = 0; // any key concludes (or breaks) the chord
    let command = table.get(combo);
    // Static bindings always win a collision. Settings are checked on each keydown,
    // so a changed palette binding needs no listener rebind.
    if (command) {
      if (xChordOwnsKey) {
        selectTapUntil = 0;
        return; // the second key of g+h / g+s / g+f — X's, not ours
      }
      // s then s → select-and-add-to-list (only when bare s is toggle-select).
      if (command === "toggle-select") {
        if (now() < selectTapUntil) {
          command = "select-and-add-to-list";
          selectTapUntil = 0;
        } else {
          selectTapUntil = now() + SS_WINDOW_MS;
        }
      } else {
        selectTapUntil = 0;
      }
      if (opts.run(command) === false) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    selectTapUntil = 0;
    if (xChordOwnsKey) return;
    const paletteHotkey = opts.surfaces?.paletteHotkey();
    if (!paletteHotkey || validatePaletteHotkey(paletteHotkey, opts.keymap)) return;
    if (!matchesCombo(e, paletteHotkey)) return;
    if (opts.surfaces?.togglePalette() === false) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };

  doc.addEventListener("keydown", handler, true);
  return () => doc.removeEventListener("keydown", handler, true);
}
