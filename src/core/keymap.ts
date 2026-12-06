export type CommandId =
  | "mute"
  | "not-interested"
  | "add-to-list"
  | "add-to-default-list"
  | "save-to-default-folder"
  | "open-folder-picker"
  | "block"
  | "toggle-select"
  /** Double-tap `s`: keep the focused author selected and open the List picker. */
  | "select-and-add-to-list"
  | "toggle-select-mode"
  | "toggle-filter"
  | "toggle-reveal"
  | "help"
  | "escape"
  | "undo"
  | "next-post"
  | "previous-post";

export interface KeyBinding {
  combo: string;
  command: CommandId;
}

/**
 * Default bindings (Alt+key per the user's choice). X's own action/navigation keys
 * are NOT bound: j/k (cursor), l (like), i (unassigned by X but left free), b
 * (bookmark), u (mute account), r/t/o/n, x (block), and every g-chord
 * (see CHORD_WINDOW_MS) keep their native meaning. Bare `b` is X's bookmark and
 * bare `x` is X's block — Lasso leaves both alone.
 *
 * Selection uses `s` (live X maps bare `s` to Share; we intentionally override it):
 * one `s` toggles the focused author, a second `s` within SS_WINDOW_MS keeps them
 * selected and opens the List picker. Select mode is on free `c`.
 *
 * Alt+B and Alt+Shift+B are the Folder pair: Alt+Shift+B files into the default
 * Folder, Alt+B opens the Folder Picker (#71). Mute (Alt+m) is intentionally
 * unbound at the user's request — the `mute` command still exists for
 * programmatic use. Escape/z/? and the filter keys' handlers return false when
 * Lasso has nothing to do, so X's own keys keep working. f/h are free on x.com
 * (only g+f / g+h chords use them, which the chord guard passes through).
 */
export const DEFAULT_KEYMAP: KeyBinding[] = [
  { combo: "Alt+n", command: "not-interested" },
  { combo: "Alt+l", command: "add-to-list" },
  { combo: "Alt+Shift+l", command: "add-to-default-list" },
  { combo: "Alt+Shift+b", command: "save-to-default-folder" },
  { combo: "Alt+b", command: "open-folder-picker" },
  { combo: "s", command: "toggle-select" },
  { combo: "c", command: "toggle-select-mode" },
  { combo: "f", command: "toggle-filter" },
  { combo: "h", command: "toggle-reveal" },
  { combo: "?", command: "help" },
  { combo: "Escape", command: "escape" },
  { combo: "z", command: "undo" },
];

const MOD_ORDER = ["Alt", "Ctrl", "Meta", "Shift"] as const;

type ComboSpec = {
  key: string;
  alt: boolean;
  ctrl: boolean;
  meta: boolean;
  shift: boolean;
  mod: boolean;
};

/** Canonical "Alt+Shift+l" form: modifiers in a fixed order, single keys lowercased. */
export function canonicalCombo(combo: string): string {
  const parts = combo
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  const mods = new Set(parts.slice(0, -1).map((m) => m.toLowerCase()));
  const key = parts.at(-1) ?? "";
  const ordered = MOD_ORDER.filter((m) => mods.has(m.toLowerCase()));
  return [...ordered, key.length === 1 ? key.toLowerCase() : key].join("+");
}

function parseCombo(combo: string): ComboSpec | null {
  const parts = combo
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);
  const key = parts.at(-1);
  if (key === undefined) return null;
  const modifiers = parts.slice(0, -1).map((part) => part.toLowerCase());
  if (!key || key.includes("+") || new Set(modifiers).size !== modifiers.length) return null;
  if (modifiers.some((part) => !["alt", "ctrl", "meta", "shift", "mod"].includes(part))) {
    return null;
  }
  const mod = modifiers.includes("mod");
  if (mod && (modifiers.includes("ctrl") || modifiers.includes("meta"))) return null;
  return {
    key: key.length === 1 ? key.toLowerCase() : key,
    alt: modifiers.includes("alt"),
    ctrl: modifiers.includes("ctrl"),
    meta: modifiers.includes("meta"),
    shift: modifiers.includes("shift"),
    mod,
  };
}

function matchesSpec(spec: ComboSpec, combo: string): boolean {
  const event = parseCombo(combo);
  if (!event || spec.key !== event.key) return false;
  if (spec.alt !== event.alt || spec.shift !== event.shift) return false;
  if (spec.mod) return event.ctrl || event.meta;
  return spec.ctrl === event.ctrl && spec.meta === event.meta;
}

/** True when a serialized event combo matches a configured combo grammar. */
export function matchesComboString(eventCombo: string, combo: string): boolean {
  const spec = parseCombo(combo);
  if (!spec) return false;
  return matchesSpec(spec, eventCombo);
}

/** True when a user-configured combo and a static combo can match one keydown. */
export function combosCollide(first: string, second: string): boolean {
  const a = parseCombo(first);
  const b = parseCombo(second);
  if (!a || !b || a.key !== b.key) return false;
  for (const alt of [false, true]) {
    for (const ctrl of [false, true]) {
      for (const meta of [false, true]) {
        for (const shift of [false, true]) {
          const event = `${alt ? "Alt+" : ""}${ctrl ? "Ctrl+" : ""}${meta ? "Meta+" : ""}${shift ? "Shift+" : ""}${a.key}`;
          if (matchesSpec(a, event) && matchesSpec(b, event)) return true;
        }
      }
    }
  }
  return false;
}

/** Palette bindings are deliberate chords: no bare X keys and no static clashes. */
export function validatePaletteHotkey(
  combo: string,
  keymap: KeyBinding[] = DEFAULT_KEYMAP,
): string | null {
  const spec = parseCombo(combo);
  if (
    !spec ||
    !spec.key ||
    (spec.key.length > 1 &&
      !/^(Escape|Enter|Tab|Space|Arrow(?:Up|Down|Left|Right))$/.test(spec.key))
  ) {
    return "Use a key plus modifiers, e.g. Mod+Shift+F.";
  }
  if (!(spec.alt || spec.ctrl || spec.meta || spec.mod)) {
    return "Use Ctrl, Meta, Mod, or Alt.";
  }
  if (keymap.some((binding) => combosCollide(combo, binding.combo))) {
    return "That key is already used by Lasso.";
  }
  return null;
}
