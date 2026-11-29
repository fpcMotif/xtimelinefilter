import * as stylex from "@stylexjs/stylex";
import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";

import { DEFAULT_KEYMAP, type KeyBinding } from "@/content/keyboard";
import { type Coach, createCoach } from "@/core/coach";
import { createFilterStore, type FilterStore } from "@/core/filter-store";
import { detectPlatform, keycaps, type Platform } from "@/core/keycaps";
import { readCachedCatalog } from "@/core/list-cache";
import { present } from "@/core/narrow";
import { requestLassoDataClear, type ClearDataResponse } from "@/core/protocol";
import { type BackendStrategy, createSettings, type SettingsStore } from "@/core/settings";
import { PRIVACY_LINE } from "@/core/strings";
import { LinkRulesEditor, MyLanguagesEditor } from "@/options/FilterOptions";
import { createFoldersClient, type FoldersClient } from "@/options/folders-client";
import { FoldersOptions } from "@/options/FoldersOptions";
import { PresetManager, SurfaceOptions } from "@/options/SurfaceOptions";
import { useSettingsDraft } from "@/options/use-settings-draft";
import { defaultMembershipStoreProbe } from "@/packages/membership-store/factory";
import type { MembershipStoreProbe, OwnerCatalog } from "@/packages/membership-store/types";
import { breakpoints } from "@/ui/breakpoints.stylex";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Kbd,
  LassoMark,
  RadioCard,
  Switch,
} from "@/ui/components";
import { CriteriaMatrix } from "@/ui/criteria-matrix";
import { motion } from "@/ui/motion.stylex";
import { select } from "@/ui/select.stylex";
import { COMMAND_LABELS } from "@/ui/ShortcutsSheet";
import { tokens } from "@/ui/tokens.stylex";
import { useSignalValue } from "@/ui/use-signal-value";

/** Story beat 9: the promised backend disclosure, verbatim. */
export const ACTIVATION_COPY = {
  auto: "On every visit (default)",
  "on-demand": "Only when I use the toolbar or press c",
} as const;

const ACTIVATIONS = ["auto", "on-demand"] as const;
const BACKENDS: BackendStrategy[] = ["dom", "rest", "graphql"];

export const BACKEND_COPY: Record<BackendStrategy, { title: string; detail: string }> = {
  dom: {
    title: "Drive X's own English menus",
    detail: "Slow. Requires a currently visible post and uses only what you could click yourself.",
  },
  rest: {
    title: "X's web REST endpoints",
    detail: "Fast. The same calls X's site makes, not the developer API.",
  },
  graphql: {
    title: "GraphQL",
    detail:
      "Fastest. Uses private endpoints and reads operation IDs from X's page bundles. May break or conflict with X policy. Opt in deliberately.",
  },
};

export const DEFAULT_LIST_NONE = "None — always ask";

export function chordLabel(combo: string, platform: Platform): string {
  return keycaps(combo, platform).join(platform === "mac" ? "" : "+");
}

export const defaultListHint = (platform: Platform) =>
  `${chordLabel("Alt+Shift+l", platform)} adds straight to this List.`;
export const DEFAULT_LIST_HINT = defaultListHint("other");

export const SYNC_HELPER =
  "Use the same deployment URL and device key in another Chrome installation to replicate your account-free Folders and Saved Posts. The same personal connection also enables the optional Owner/List Mirror. Leave either blank for local-only Folders.";
export const SYNC_WARNING = "Anyone with this URL and key can access the same personal collection.";

/** Names everything Privacy Clear destroys, so the on-screen promise matches it. */
export const CLEAR_CONFIRMATION =
  "Clear browser settings, cached Lists, coach state, Folders, and Saved Posts? Mirror data stays in Convex.";

export const CONVEX_URL_ERROR = "Enter an https://*.convex.cloud deployment URL.";
export const CONVEX_TEST_ERROR = "Connection failed. Check the URL and device key.";
const CONVEX_URL_ERROR_ID = "convex-url-error";

/**
 * A deployment URL allowed by the extension manifest and CSP. Validation here
 * prevents storing a value the runtime cannot reach.
 */
export function isValidConvexUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname.endsWith(".convex.cloud");
  } catch {
    return false;
  }
}

export const RAIL = [
  { label: "General", target: "activation" },
  { label: "Connection", target: "connection" },
  { label: "Lists", target: "lists" },
  { label: "Folders", target: "folders" },
  { label: "Shortcuts", target: "shortcuts" },
  { label: "Timeline filter", target: "filter" },
  { label: "Surfaces", target: "surfaces" },
  { label: "Sync", target: "sync" },
  { label: "Accessibility", target: "access" },
  { label: "Privacy", target: "privacy" },
] as const;

export interface OptionsAppProps {
  settings?: SettingsStore;
  coach?: Coach;
  catalogReader?: () => Promise<OwnerCatalog[]>;
  clearData?: () => Promise<ClearDataResponse>;
  keymap?: KeyBinding[];
  platform?: Platform;
  filter?: FilterStore;
  foldersClient?: FoldersClient;
  mirrorProbe?: MembershipStoreProbe;
}

/**
 * The real options page (story beat 9): a two-pane settings app — a sticky nav
 * rail beside content cards. Every setting that once lived only in
 * chrome.storage gets a surface, the strongest trust facts move into
 * user-facing copy, and the data Lasso keeps is named and wipeable.
 */

const RAIL_ITEM = 34;
const RAIL_GAP = 2;

const pulse = stylex.keyframes({
  "0%, 100%": { opacity: 1 },
  "50%": { opacity: 0.5 },
});

const styles = stylex.create({
  layoutLoading: {
    marginInline: "auto",
    display: "flex",
    flexDirection: {
      default: "column",
      [breakpoints.md]: "row",
    },
    width: "100%",
    maxWidth: "920px",
    gap: {
      default: "1.25rem",
      [breakpoints.md]: "2rem",
    },
    paddingInline: {
      default: "1rem",
      [breakpoints.md]: "1.5rem",
    },
    paddingTop: {
      default: 0,
      [breakpoints.md]: "2.5rem",
    },
    paddingBottom: "2.5rem",
    boxSizing: "border-box",
  },
  loadingTopGap: {
    paddingTop: "2.5rem",
  },
  asideNav: {
    position: {
      default: "sticky",
      [breakpoints.md]: "static",
    },
    top: 0,
    zIndex: 10,
    width: {
      default: "auto",
      [breakpoints.md]: "196px",
    },
    flexShrink: 0,
    marginInline: {
      default: "-1rem",
      [breakpoints.md]: 0,
    },
    backgroundColor: {
      default: "oklch(from " + tokens.background + " l c h / 0.82)",
      [breakpoints.md]: "transparent",
    },
    backdropFilter: {
      default: "blur(12px)",
      [breakpoints.md]: "none",
    },
    borderBottomWidth: {
      default: "1px",
      [breakpoints.md]: 0,
    },
    borderBottomStyle: "solid",
    borderBottomColor: "oklch(from " + tokens.border + " l c h / 0.7)",
  },
  mdOnly: {
    display: {
      default: "none",
      [breakpoints.md]: "flex",
    },
  },
  mdOnlyBlock: {
    display: {
      default: "none",
      [breakpoints.md]: "block",
    },
  },
  nav: {
    position: "relative",
    display: "flex",
    flexDirection: {
      default: "row",
      [breakpoints.md]: "column",
    },
    gap: {
      default: "0.25rem",
      [breakpoints.md]: RAIL_GAP + "px",
    },
    overflowX: {
      default: "auto",
      [breakpoints.md]: "visible",
    },
    scrollbarWidth: "none",
    paddingInline: {
      default: "1rem",
      [breakpoints.md]: 0,
    },
    paddingBlock: {
      default: "0.5rem",
      [breakpoints.md]: 0,
    },
  },
  railIndicator: {
    display: {
      default: "none",
      [breakpoints.md]: "block",
    },
    pointerEvents: "none",
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    height: RAIL_ITEM + "px",
    borderRadius: tokens.radiusLg,
    backgroundColor: tokens.secondary,
    transitionProperty: "transform",
    transitionDuration: "260ms",
    transitionTimingFunction: tokens.easeOut,
    "::before": {
      content: '""',
      position: "absolute",
      left: "0.75rem",
      top: "50%",
      width: "0.375rem",
      height: "0.375rem",
      marginTop: "-0.1875rem",
      borderRadius: tokens.radiusFull,
      backgroundColor: tokens.primary,
    },
  },
  mainEnter: {
    animationName: motion.fade,
    animationDuration: "240ms",
    animationTimingFunction: tokens.easeOut,
  },
  layoutError: {
    marginInline: "auto",
    display: "flex",
    width: "100%",
    maxWidth: "920px",
    flexDirection: "column",
    gap: "0.75rem",
    paddingInline: "1.5rem",
    paddingBlock: "2.5rem",
    boxSizing: "border-box",
  },
  aside: {
    display: {
      default: "none",
      [breakpoints.md]: "block",
    },
    width: "196px",
    flexShrink: 0,
  },
  asideSkeleton: {
    backgroundColor: tokens.secondary,
    height: "11rem",
    animationName: pulse,
    animationDuration: "2s",
    animationTimingFunction: "cubic-bezier(0.4, 0, 0.6, 1)",
    animationIterationCount: "infinite",
    borderRadius: tokens.radiusXl,
  },
  mainContent: {
    display: "flex",
    minWidth: 0,
    flex: 1,
    flexDirection: "column",
    gap: "1.25rem",
  },
  mainSkeletonH16: {
    backgroundColor: tokens.secondary,
    height: "4rem",
    width: "50%",
    animationName: pulse,
    animationDuration: "2s",
    animationTimingFunction: "cubic-bezier(0.4, 0, 0.6, 1)",
    animationIterationCount: "infinite",
    borderRadius: tokens.radiusXl,
  },
  mainSkeletonH48: {
    backgroundColor: tokens.secondary,
    height: "12rem",
    animationName: pulse,
    animationDuration: "2s",
    animationTimingFunction: "cubic-bezier(0.4, 0, 0.6, 1)",
    animationIterationCount: "infinite",
    borderRadius: tokens.radiusXl,
  },
  mainSkeletonH72: {
    backgroundColor: tokens.secondary,
    height: "18rem",
    animationName: pulse,
    animationDuration: "2s",
    animationTimingFunction: "cubic-bezier(0.4, 0, 0.6, 1)",
    animationIterationCount: "infinite",
    borderRadius: tokens.radiusXl,
  },
  stickyNav: {
    position: "sticky",
    top: "2.5rem",
    display: "flex",
    flexDirection: "column",
    gap: "0.25rem",
  },
  brandHeader: {
    marginBottom: "1rem",
    display: "flex",
    flexDirection: "column",
    gap: "0.25rem",
    paddingInline: "0.75rem",
  },
  brandRow: {
    display: "flex",
    alignItems: "center",
    gap: "0.625rem",
  },
  brandMark: {
    color: tokens.primary,
  },
  brandTitle: {
    fontSize: "17px",
    fontWeight: "700",
    letterSpacing: "-0.025em",
  },
  brandSubtitle: {
    color: tokens.faint,
    fontSize: tokens.textXs,
    fontWeight: "500",
  },
  navCol: {
    display: "flex",
    flexDirection: "column",
    gap: "0.25rem",
  },
  localFirstBadgeWrap: {
    marginTop: "1rem",
    paddingInline: "0.75rem",
  },
  headerCol: {
    display: "flex",
    flexDirection: "column",
    gap: "0.25rem",
  },
  pageTitle: {
    fontSize: "24px",
    fontWeight: "700",
    letterSpacing: "-0.025em",
    margin: 0,
  },
  pageSubtitle: {
    color: tokens.mutedForeground,
    fontSize: tokens.textSm,
    margin: 0,
  },
  errorTextSm: {
    color: tokens.destructive,
    fontSize: tokens.textSm,
    margin: 0,
  },
  errorTextXs: {
    color: tokens.destructive,
    fontSize: tokens.textXs,
    margin: 0,
  },
  errorTextCompact: {
    color: tokens.destructive,
    fontSize: tokens.textCompact,
    margin: 0,
  },
  colGap2: {
    display: "flex",
    flexDirection: "column",
    gap: "0.5rem",
  },
  colGap3: {
    display: "flex",
    flexDirection: "column",
    gap: "0.75rem",
  },
  colGap1: {
    display: "flex",
    flexDirection: "column",
    gap: "0.25rem",
  },
  colGap1_5: {
    display: "flex",
    flexDirection: "column",
    gap: "0.375rem",
  },
  rowBetween: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "0.75rem",
  },
  rowBetweenTextSm: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "0.75rem",
    fontSize: tokens.textSm,
  },
  rowBetweenMb3: {
    marginBottom: "0.75rem",
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "0.75rem",
    fontSize: tokens.textSm,
  },
  rowBetweenTextMd: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "0.75rem",
    fontSize: tokens.textMd,
  },
  rowBetweenMb4TextMd: {
    marginBottom: "1rem",
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "0.75rem",
    fontSize: tokens.textMd,
  },
  rowGap3Mt3: {
    marginTop: "0.75rem",
    display: "flex",
    alignItems: "center",
    gap: "0.75rem",
  },
  table: {
    width: "100%",
    borderCollapse: "collapse",
  },
  srOnly: {
    position: "absolute",
    width: "1px",
    height: "1px",
    padding: 0,
    margin: "-1px",
    overflow: "hidden",
    clip: "rect(0, 0, 0, 0)",
    whiteSpace: "nowrap",
    borderWidth: 0,
  },
  tableRow: {
    borderBottomWidth: {
      default: "1px",
      ":last-child": 0,
    },
    borderStyle: "solid",
    borderColor: "oklch(from " + tokens.border + " l c h / 0.6)",
  },
  tableHeaderCell: {
    paddingBlock: "0.5rem",
    textAlign: "left",
    fontSize: tokens.textSm,
    fontWeight: "400",
  },
  tableCell: {
    paddingBlock: "0.5rem",
    textAlign: "right",
  },
  kbdMl1: {
    marginLeft: "0.25rem",
  },
  faintCompactMt3: {
    color: tokens.faint,
    fontSize: tokens.textCompact,
    marginTop: "0.75rem",
    marginInline: 0,
    marginBottom: 0,
  },
  faintCompactMt1: {
    color: tokens.faint,
    fontSize: tokens.textCompact,
    marginTop: "0.25rem",
    marginInline: 0,
    marginBottom: 0,
  },
  faintXs: {
    color: tokens.faint,
    fontSize: tokens.textXs,
    margin: 0,
  },
  faintXsBlockMt0_5: {
    color: tokens.faint,
    marginTop: "0.125rem",
    display: "block",
    fontSize: tokens.textXs,
  },
  subMt5: {
    marginTop: "1.25rem",
  },
  mirrorGrid: {
    display: "flex",
    flexDirection: {
      default: "column",
      [breakpoints.sm]: "row",
    },
    gap: "0.75rem",
  },
  flex1Col1_5: {
    display: "flex",
    flex: 1,
    flexDirection: "column",
    gap: "0.375rem",
  },
  sectionLabel: {
    color: tokens.faint,
    fontSize: tokens.text2xs,
    fontWeight: "600",
    letterSpacing: "0.025em",
    textTransform: "uppercase",
  },
  statusConnected: {
    color: tokens.success,
    fontWeight: "500",
  },
  savedDock: {
    pointerEvents: "none",
    position: "fixed",
    insetInline: 0,
    bottom: "1.25rem",
    zIndex: 20,
    display: "flex",
    justifyContent: "center",
  },
  savedPill: {
    display: "inline-flex",
    alignItems: "center",
    gap: "0.375rem",
    borderRadius: tokens.radiusFull,
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: tokens.border,
    backgroundColor: tokens.popover,
    color: tokens.popoverForeground,
    boxShadow: "0 4px 14px oklch(0 0 0 / 0.16)",
    paddingInline: "0.75rem",
    paddingBlock: "0.375rem",
    fontSize: tokens.textCompact,
    fontWeight: "600",
    animationName: motion.rise,
    animationDuration: "220ms",
    animationTimingFunction: tokens.easeOut,
    "::before": {
      content: '""',
      width: "0.375rem",
      height: "0.375rem",
      borderRadius: tokens.radiusFull,
      backgroundColor: tokens.success,
    },
  },
  switchRow: {
    cursor: "pointer",
  },
  syncWarning: {
    marginTop: 0,
    marginInline: 0,
    marginBottom: "0.875rem",
    borderRadius: tokens.radiusLg,
    backgroundColor: tokens.secondary,
    color: tokens.foreground,
    paddingInline: "0.75rem",
    paddingBlock: "0.5rem",
    fontSize: tokens.textCompact,
    fontWeight: "500",
  },
  textSm: {
    fontSize: tokens.textSm,
    margin: 0,
  },
  textXs: {
    fontSize: tokens.textXs,
  },
  clearDangerBox: {
    borderColor: "rgba(239, 68, 68, 0.3)",
    backgroundColor: "rgba(239, 68, 68, 0.05)",
    marginTop: "1rem",
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "0.75rem",
    borderRadius: tokens.radiusXl,
    borderWidth: "1px",
    borderStyle: "solid",
    padding: "1rem",
  },
  textCompactMedium: {
    fontSize: tokens.textCompact,
    fontWeight: "500",
  },
  mutedCompact: {
    color: tokens.mutedForeground,
    fontSize: tokens.textCompact,
    margin: 0,
  },
  mutedCompactMt2: {
    color: tokens.mutedForeground,
    fontSize: tokens.textCompact,
    marginTop: "0.5rem",
    marginInline: 0,
    marginBottom: 0,
  },
  railButton: {
    position: "relative",
    fontSize: tokens.textCompact,
    fontWeight: "500",
    display: "flex",
    flexShrink: 0,
    alignItems: "center",
    height: RAIL_ITEM + "px",
    whiteSpace: "nowrap",
    borderRadius: tokens.radiusLg,
    paddingLeft: {
      default: "0.75rem",
      [breakpoints.md]: "1.75rem",
    },
    paddingRight: "0.75rem",
    textAlign: "left",
    transitionProperty: "color, background-color, scale",
    transitionDuration: "150ms",
    transitionTimingFunction: tokens.easeOut,
    outline: "none",
    border: "none",
    cursor: "pointer",
    scale: {
      default: "1",
      ":active": "0.98",
    },
    ":focus-visible": {
      boxShadow: "0 0 0 2px oklch(from " + tokens.ring + " l c h / 0.55)",
    },
  },
  railButtonActive: {
    backgroundColor: {
      default: tokens.secondary,
      [breakpoints.md]: "transparent",
    },
    color: tokens.foreground,
  },
  railButtonInactive: {
    color: tokens.mutedForeground,
    backgroundColor: {
      default: "transparent",
      ":hover": "oklch(from " + tokens.secondary + " l c h / 0.6)",
    },
    ":hover": {
      color: tokens.foreground,
    },
  },
  cardScrollMt: {
    scrollMarginTop: {
      default: "4.25rem",
      [breakpoints.md]: "2.5rem",
    },
    boxShadow: "0 1px 2px oklch(0 0 0 / 0.05)",
  },
  replayRow: {
    marginTop: "1rem",
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "0.75rem",
  },
  clearCopy: {
    display: "flex",
    minWidth: "12rem",
    flex: 1,
    flexDirection: "column",
    gap: "0.125rem",
  },
  subContainer: {
    marginBottom: "0.5rem",
  },
  subHeading: {
    marginBottom: "0.25rem",
    fontSize: tokens.textSm,
    fontWeight: "600",
    margin: 0,
  },
  select: {
    borderColor: tokens.input,
    backgroundColor: tokens.secondary,
    color: tokens.foreground,
    height: "2.25rem",
    width: "100%",
    borderRadius: tokens.radiusMd,
    borderWidth: "1px",
    borderStyle: "solid",
    paddingLeft: "0.75rem",
    paddingRight: "2rem",
    fontSize: tokens.textSm,
    outline: "none",
    appearance: "none",
    cursor: "pointer",
    textOverflow: "ellipsis",
    backgroundImage: select.chevron,
    backgroundRepeat: "no-repeat",
    backgroundPosition: "right 0.75rem center",
    transitionProperty: "color, box-shadow, border-color",
    transitionDuration: "150ms",
    ":hover": {
      borderColor: tokens.faint,
    },
    ":focus-visible": {
      borderColor: tokens.primary,
      boxShadow: "0 0 0 2px oklch(from " + tokens.ring + " l c h / 0.4)",
    },
  },
});

export function OptionsApp({
  settings: settingsProp,
  coach: coachProp,
  catalogReader: catalogReaderProp,
  clearData: clearDataProp,
  keymap = DEFAULT_KEYMAP,
  platform = detectPlatform(),
  filter: filterProp,
  mirrorProbe = defaultMembershipStoreProbe,
  foldersClient: foldersClientProp,
}: OptionsAppProps) {
  // Create the stores ONCE per mount — never as parameter defaults. A
  // `createSettings()`/`createFilterStore()` default re-runs on every render,
  // yielding a fresh store (and signal) each time; fed into the useEffect deps
  // below and useSignalValue, each fresh reference triggers setCurrent/setValue
  // → re-render → new store → an infinite render loop that pegs the main thread
  // (live-verified: the prop-less entry mounts painted once, then froze, so
  // edits never persisted — "flips then reverts"). Tests inject stable stores,
  // so they never tripped it.
  const settings = useMemo(() => settingsProp ?? createSettings(), [settingsProp]);
  const coach = useMemo(() => coachProp ?? createCoach(), [coachProp]);
  const filter = useMemo(() => filterProp ?? createFilterStore(), [filterProp]);
  const catalogReader = useMemo(() => catalogReaderProp ?? readCachedCatalog, [catalogReaderProp]);
  const clearData = clearDataProp ?? requestLassoDataClear;
  const foldersClient = useMemo(
    () => foldersClientProp ?? createFoldersClient(),
    [foldersClientProp],
  );

  const [mirrorDraft, setMirrorDraft] = useState({ url: "", deviceKey: "" });
  const [lists, setLists] = useState<
    Array<{ id: string; name: string; owner: string; ownerUserId: string }>
  >([]);
  const [cleared, setCleared] = useState(false);
  const [clearFailed, setClearFailed] = useState(false);
  const [replayed, setReplayed] = useState(false);
  const [urlError, setUrlError] = useState(false);
  const [savedTick, setSavedTick] = useState(0);
  const [mirrorTest, setMirrorTest] = useState<"idle" | "testing" | "connected" | "failed">("idle");
  const [confirmClear, setConfirmClear] = useState(false);
  const [activeRail, setActiveRail] = useState<string>(RAIL[0].target);
  const mounted = useRef(false);
  const railJump = useRef(false);
  const railNav = useRef<HTMLElement>(null);
  const catalogRevision = useRef(0);
  const filterState = useSignalValue(filter.state);
  const { current, latest, loadError, saveError, retry, patch, beginClear } =
    useSettingsDraft(settings);
  const presentedSettings = useRef<typeof current>(null);
  const presentedMirrorDraft = useRef(mirrorDraft);
  presentedSettings.current = current;
  presentedMirrorDraft.current = mirrorDraft;
  const loaded = current !== null;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useLayoutEffect(() => {
    if (!latest) return;
    setMirrorDraft({
      url: latest.convexUrl ?? "",
      deviceKey: latest.convexDeviceKey ?? "",
    });
  }, [latest]);

  useEffect(() => {
    let active = true;
    const readRevision = catalogRevision.current;
    void filter.load();
    void catalogReader()
      .then((catalog) => {
        if (!active || !mounted.current || catalogRevision.current !== readRevision) return;
        setLists(
          catalog.flatMap(({ owner, lists: ownerLists }) =>
            ownerLists.map((list) => ({
              ...list,
              owner: owner.screenName,
              ownerUserId: owner.userId,
            })),
          ),
        );
      })
      .catch(() => {
        if (active && mounted.current && catalogRevision.current === readRevision) setLists([]);
      });
    return () => {
      active = false;
    };
  }, [catalogReader, filter, filterProp]);

  useEffect(() => {
    if (filterProp) return;
    return () => filter.dispose();
  }, [filter, filterProp]);

  // Rail scroll-spy: the highlight follows reading position, not just clicks.
  // happy-dom has no IntersectionObserver; the rail then stays click-driven.
  useEffect(() => {
    if (!loaded || typeof IntersectionObserver === "undefined") return;
    const atPageEnd = () =>
      window.scrollY > 0 &&
      window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
    const io = new IntersectionObserver(
      (entries) => {
        if (railJump.current || atPageEnd()) return;
        for (const entry of entries) {
          if (entry.isIntersecting) setActiveRail(entry.target.id);
        }
      },
      { rootMargin: "-15% 0px -70% 0px" },
    );
    for (const { target } of RAIL) io.observe(present(document.getElementById(target), target));
    const releaseJump = () => {
      railJump.current = false;
    };
    const onScroll = () => {
      if (!railJump.current && atPageEnd()) setActiveRail(RAIL.at(-1)?.target ?? RAIL[0].target);
    };
    window.addEventListener("scrollend", releaseJump);
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      io.disconnect();
      window.removeEventListener("scrollend", releaseJump);
      window.removeEventListener("scroll", onScroll);
    };
  }, [loaded]);

  useEffect(() => {
    const nav = railNav.current;
    const item = nav?.querySelector<HTMLElement>('[aria-current="true"]');
    if (!nav || !item || nav.scrollWidth <= nav.clientWidth) return;
    nav.scrollTo?.({
      left: item.offsetLeft - (nav.clientWidth - item.offsetWidth) / 2,
      behavior: "smooth",
    });
  }, [activeRail, loaded]);

  useEffect(() => {
    document.documentElement.toggleAttribute("data-hc", Boolean(current?.highContrast));
  }, [current?.highContrast]);

  useEffect(() => {
    if (savedTick === 0) return;
    const timer = setTimeout(() => setSavedTick(0), 1600);
    return () => clearTimeout(timer);
  }, [savedTick]);

  if (!current && loadError) {
    return (
      <main {...stylex.props(styles.layoutError)}>
        <p role="alert" {...stylex.props(styles.errorTextSm)}>
          Could not load settings.
        </p>
        <div>
          <Button variant="outline" size="pill" onClick={retry}>
            Retry
          </Button>
        </div>
      </main>
    );
  }

  if (!current) {
    return (
      <div data-loading="" {...stylex.props(styles.layoutLoading, styles.loadingTopGap)}>
        <aside {...stylex.props(styles.aside)}>
          <div {...stylex.props(styles.asideSkeleton)} />
        </aside>
        <main {...stylex.props(styles.mainContent)}>
          <div {...stylex.props(styles.mainSkeletonH16)} />
          <div {...stylex.props(styles.mainSkeletonH48)} />
          <div {...stylex.props(styles.mainSkeletonH72)} />
        </main>
      </div>
    );
  }

  const save = (p: Parameters<typeof patch>[0]) => {
    patch(p, () => setSavedTick((tick) => tick + 1));
  };

  const patchSync = (p: Parameters<typeof patch>[0]) => {
    patch(p, () => {
      setSavedTick((tick) => tick + 1);
      setMirrorTest("idle");
    });
  };

  const probeMirror = async (): Promise<void> => {
    const config = { url: mirrorDraft.url.trim(), deviceKey: mirrorDraft.deviceKey.trim() };
    if (
      !isValidConvexUrl(config.url) ||
      !config.deviceKey ||
      current.convexUrl !== config.url ||
      current.convexDeviceKey !== config.deviceKey
    ) {
      return;
    }
    const isCurrentConfig = () => {
      const presented = presentedSettings.current;
      const draft = presentedMirrorDraft.current;
      return (
        presented?.convexUrl === config.url &&
        presented.convexDeviceKey === config.deviceKey &&
        draft.url.trim() === config.url &&
        draft.deviceKey.trim() === config.deviceKey
      );
    };
    setMirrorTest("testing");
    try {
      await mirrorProbe.probe(config);
      if (mounted.current && isCurrentConfig()) {
        setMirrorTest("connected");
      }
    } catch {
      if (mounted.current && isCurrentConfig()) {
        setMirrorTest("failed");
      }
    }
  };

  return (
    <div {...stylex.props(styles.layoutLoading)}>
      <aside {...stylex.props(styles.asideNav)}>
        <div {...stylex.props(styles.stickyNav)}>
          <div {...stylex.props(styles.brandHeader, styles.mdOnly)}>
            <div {...stylex.props(styles.brandRow)}>
              <LassoMark size={22} sx={styles.brandMark} />
              <span {...stylex.props(styles.brandTitle)}>Lasso</span>
            </div>
            <span {...stylex.props(styles.brandSubtitle)}>Settings</span>
          </div>
          <nav ref={railNav} aria-label="Settings sections" {...stylex.props(styles.nav)}>
            <span
              aria-hidden="true"
              {...stylex.props(styles.railIndicator)}
              style={{
                transform: `translateY(${
                  RAIL.findIndex((item) => item.target === activeRail) * (RAIL_ITEM + RAIL_GAP)
                }px)`,
              }}
            />
            {RAIL.map((item) => (
              <RailItem
                key={item.target}
                label={item.label}
                target={item.target}
                active={item.target === activeRail}
                onActivate={() => {
                  railJump.current = true;
                  setActiveRail(item.target);
                }}
              />
            ))}
          </nav>
          <div {...stylex.props(styles.localFirstBadgeWrap, styles.mdOnlyBlock)}>
            <Badge variant="success">Local-first</Badge>
          </div>
        </div>
      </aside>

      <main {...stylex.props(styles.mainContent, styles.mainEnter)}>
        <header {...stylex.props(styles.colGap1)}>
          <h1 {...stylex.props(styles.pageTitle)}>Settings</h1>
          <p {...stylex.props(styles.pageSubtitle)}>How and when Lasso runs on x.com.</p>
        </header>
        {saveError && (
          <p role="alert" {...stylex.props(styles.errorTextSm)}>
            Could not save settings. Try again.
          </p>
        )}

        <Section title="Activation" id="activation">
          <div
            role="radiogroup"
            aria-labelledby="activation-title"
            {...stylex.props(styles.colGap2)}
          >
            {ACTIVATIONS.map((value) => (
              <RadioCard
                key={value}
                name="activation"
                checked={current.activation === value}
                onSelect={() => save({ activation: value })}
              >
                {ACTIVATION_COPY[value]}
              </RadioCard>
            ))}
          </div>
        </Section>

        <Section
          title="How Lasso talks to X"
          id="connection"
          helper="Pick the engine. Faster engines reach deeper into X's private surface."
        >
          <div
            role="radiogroup"
            aria-labelledby="connection-title"
            {...stylex.props(styles.colGap2)}
          >
            {BACKENDS.map((value) => (
              <RadioCard
                key={value}
                name="backend"
                checked={current.backend === value}
                onSelect={() => save({ backend: value })}
                description={BACKEND_COPY[value].detail}
              >
                {BACKEND_COPY[value].title}
              </RadioCard>
            ))}
          </div>
        </Section>

        <Section title="Default List" id="lists">
          <select
            aria-label="Default List"
            value={
              current.defaultList
                ? `${current.defaultList.ownerUserId}:${current.defaultList.listId}`
                : ""
            }
            onChange={(e) => {
              const value = e.currentTarget.value;
              const separator = value.indexOf(":");
              save({
                defaultList:
                  separator < 0
                    ? undefined
                    : {
                        ownerUserId: value.slice(0, separator),
                        listId: value.slice(separator + 1),
                      },
                ...(separator < 0 ? { defaultListId: undefined } : {}),
              });
            }}
            {...stylex.props(styles.select)}
          >
            <option value="">{DEFAULT_LIST_NONE}</option>
            {lists.map((l) => (
              <option key={`${l.ownerUserId}:${l.id}`} value={`${l.ownerUserId}:${l.id}`}>
                {l.name} (@{l.owner})
              </option>
            ))}
          </select>
          {current.defaultList && (
            <p {...stylex.props(styles.mutedCompactMt2)}>{defaultListHint(platform)}</p>
          )}
          {lists.length === 0 && (
            <p {...stylex.props(styles.mutedCompactMt2)}>
              Open x.com once so Lasso can see your Lists.
            </p>
          )}
        </Section>

        <Section
          title="Folders"
          id="folders"
          helper={`Free-form collections you own — no X account needed. File a post with ${chordLabel("Alt+Shift+b", platform)}.`}
        >
          <FoldersOptions
            client={foldersClient}
            defaultFolderId={current.defaultFolderId}
            saveChord={chordLabel("Alt+Shift+b", platform)}
            onPatchDefault={(defaultFolderId) => save({ defaultFolderId })}
          />
        </Section>

        <Section title="Keyboard shortcuts" id="shortcuts">
          <table {...stylex.props(styles.table)}>
            <caption {...stylex.props(styles.srOnly)}>
              Keyboard shortcuts available on x.com
            </caption>
            <tbody>
              {keymap.map((binding) => (
                <tr key={binding.combo} {...stylex.props(styles.tableRow)}>
                  <th scope="row" {...stylex.props(styles.tableHeaderCell)}>
                    {COMMAND_LABELS[binding.command]}
                  </th>
                  <td {...stylex.props(styles.tableCell)}>
                    {keycaps(binding.combo, platform).map((cap) => (
                      <Kbd key={cap} sx={styles.kbdMl1}>
                        {cap}
                      </Kbd>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p {...stylex.props(styles.faintCompactMt3)}>Press ? on x.com anytime.</p>
        </Section>

        <Section
          title="Timeline filter"
          id="filter"
          helper="Narrow Home and List timelines by content type. The chips, the language gate, and link categories all live here — and sync to the funnel pill on x.com and the toolbar popup."
        >
          <label
            htmlFor="filter-enabled"
            {...stylex.props(styles.rowBetweenMb4TextMd, styles.switchRow)}
          >
            Filter the timeline
            <Switch
              id="filter-enabled"
              label="Filter the timeline"
              checked={filterState.enabled}
              onChange={(on) => filter.setEnabled(on)}
            />
          </label>

          <Sub heading="What to filter">
            Cycle each chip off → only → hide. “Only” keeps just those posts; “hide” drops them.
          </Sub>
          <div {...stylex.props(styles.colGap3)}>
            <CriteriaMatrix store={filter} />
            {!filterState.enabled && (
              <p {...stylex.props(styles.faintXs)}>
                The filter is off — these chips apply once you turn it on above.
              </p>
            )}
          </div>

          <Sub heading="My languages" sx={styles.subMt5}>
            When “only my languages” is on, posts outside this allowlist are hidden.
          </Sub>
          <label
            htmlFor="filter-only-my-languages"
            {...stylex.props(styles.rowBetweenMb3, styles.switchRow)}
          >
            Only my languages
            <Switch
              id="filter-only-my-languages"
              label="Only my languages"
              checked={filterState.onlyMyLanguages}
              onChange={(on) => filter.setOnlyMyLanguages(on)}
            />
          </label>
          <MyLanguagesEditor store={filter} />

          <Sub heading="Link rules" sx={styles.subMt5}>
            Map a host to a category; your rules win over the built-ins. Anything unmatched is
            Article/Blog.
          </Sub>
          <LinkRulesEditor store={filter} />

          <Sub heading="Display" sx={styles.subMt5}>
            How filtered posts leave the timeline.
          </Sub>
          <label
            htmlFor="filter-compact-hidden"
            {...stylex.props(styles.rowBetweenTextSm, styles.switchRow)}
          >
            <span>
              Hide filtered posts completely
              <span {...stylex.props(styles.faintXsBlockMt0_5)}>
                Collapse rows to nothing — off keeps the slim placeholders.
              </span>
            </span>
            <Switch
              id="filter-compact-hidden"
              label="Hide filtered posts completely"
              checked={filterState.compactHidden}
              onChange={(on) => filter.setCompactHidden(on)}
            />
          </label>

          <Sub heading="Presets" sx={styles.subMt5}>
            Save the current selection, then apply it from the popup or funnel pill. Rename or
            remove saved presets here.
          </Sub>
          <PresetManager store={filter} />
        </Section>

        <Section
          title="Surfaces"
          id="surfaces"
          helper="Where the filter shows up on x.com: the floating funnel pill, the command palette, and the palette's shortcut."
        >
          <SurfaceOptions settings={current} onPatch={save} />
        </Section>

        <Section
          title="Sync across Chrome installations"
          id="sync"
          badge="Optional Convex sync"
          helper={SYNC_HELPER}
        >
          <p {...stylex.props(styles.syncWarning)}>{SYNC_WARNING}</p>
          <div {...stylex.props(styles.mirrorGrid)}>
            <div {...stylex.props(styles.flex1Col1_5)}>
              <span {...stylex.props(styles.sectionLabel)}>Deployment URL</span>
              <Input
                type="url"
                aria-label="Convex deployment URL"
                aria-describedby={urlError ? CONVEX_URL_ERROR_ID : undefined}
                aria-invalid={urlError ? "true" : undefined}
                placeholder="https://your-app.convex.cloud"
                value={mirrorDraft.url}
                onChange={(e) => {
                  const value = e.currentTarget.value;
                  setMirrorDraft((draft) => ({ ...draft, url: value }));
                  setMirrorTest("idle");
                  const raw = value.trim();
                  if (raw === "") {
                    setUrlError(false);
                    patchSync({ convexUrl: undefined });
                    return;
                  }
                  if (!isValidConvexUrl(raw)) {
                    setUrlError(true); // surface the error; never persist a boot-bricking URL
                    return;
                  }
                  setUrlError(false);
                  patchSync({ convexUrl: raw });
                }}
              />
              {urlError && (
                <span id={CONVEX_URL_ERROR_ID} role="alert" {...stylex.props(styles.errorTextXs)}>
                  {CONVEX_URL_ERROR}
                </span>
              )}
            </div>
            <div {...stylex.props(styles.flex1Col1_5)}>
              <span {...stylex.props(styles.sectionLabel)}>Device key</span>
              <Input
                type="password"
                aria-label="Convex device key"
                autocomplete="off"
                placeholder="matches LASSO_DEVICE_KEY"
                value={mirrorDraft.deviceKey}
                onChange={(e) => {
                  const value = e.currentTarget.value;
                  setMirrorDraft((draft) => ({ ...draft, deviceKey: value }));
                  setMirrorTest("idle");
                  patchSync({ convexDeviceKey: value.trim() || undefined });
                }}
              />
            </div>
          </div>
          <div {...stylex.props(styles.rowGap3Mt3)}>
            <Button
              variant="secondary"
              size="pill"
              disabled={
                mirrorTest === "testing" ||
                !isValidConvexUrl(mirrorDraft.url.trim()) ||
                !mirrorDraft.deviceKey.trim() ||
                current.convexUrl !== mirrorDraft.url.trim() ||
                current.convexDeviceKey !== mirrorDraft.deviceKey.trim()
              }
              onClick={() => void probeMirror()}
            >
              {mirrorTest === "testing" ? "Testing…" : "Test connection"}
            </Button>
            <span aria-live="polite" {...stylex.props(styles.textXs)}>
              {mirrorTest === "connected" && (
                <span {...stylex.props(styles.statusConnected)}>Connected</span>
              )}
              {mirrorTest === "failed" && (
                <span {...stylex.props(styles.errorTextSm)}>{CONVEX_TEST_ERROR}</span>
              )}
            </span>
          </div>
        </Section>

        <Section title="Accessibility" id="access">
          <label
            htmlFor="high-contrast"
            {...stylex.props(styles.rowBetweenTextMd, styles.switchRow)}
          >
            Higher-contrast buttons
            <Switch
              id="high-contrast"
              label="Higher-contrast buttons"
              checked={current.highContrast}
              onChange={(on) => save({ highContrast: on })}
            />
          </label>
          <p {...stylex.props(styles.faintCompactMt1)}>
            AA-safe deeper amber on the accent controls.
          </p>
        </Section>

        <Section title="Privacy & data" id="privacy">
          <p {...stylex.props(styles.textSm)}>{PRIVACY_LINE}</p>
          <div {...stylex.props(styles.replayRow)}>
            <Button
              variant="outline"
              size="pill"
              onClick={() =>
                void coach
                  .replayIntro()
                  .then(() => {
                    if (mounted.current) setReplayed(true);
                  })
                  .catch(() => {})
              }
            >
              Replay intro
            </Button>
            {replayed && (
              <span {...stylex.props(styles.mutedCompact)}>On your next visit to x.com</span>
            )}
          </div>
          <div {...stylex.props(styles.clearDangerBox)}>
            {confirmClear ? (
              <>
                <span {...stylex.props(styles.textCompactMedium, styles.clearCopy)}>
                  {CLEAR_CONFIRMATION}
                </span>
                <Button
                  variant="destructive"
                  size="pill"
                  onClick={() => {
                    const clear = beginClear();
                    catalogRevision.current += 1;
                    void clearData()
                      .then(({ localCleared, syncCleared }) => {
                        if (!mounted.current) return;
                        if (!localCleared || !syncCleared) {
                          clear.abort();
                          setClearFailed(true);
                          return;
                        }
                        if (!clear.finish()) {
                          setClearFailed(true);
                          return;
                        }
                        setConfirmClear(false);
                        setClearFailed(false);
                        setCleared(true);
                        setUrlError(false);
                        setMirrorTest("idle");
                        setLists([]);
                      })
                      .catch(() => {
                        clear.abort();
                        if (mounted.current) setClearFailed(true);
                      });
                  }}
                >
                  Yes, clear it
                </Button>
                <Button variant="ghost" size="pill" onClick={() => setConfirmClear(false)}>
                  Cancel
                </Button>
              </>
            ) : (
              <>
                <p {...stylex.props(styles.mutedCompact, styles.clearCopy)}>
                  Clears browser data only. It does not delete data already in your Convex
                  deployment.
                </p>
                {cleared && <span {...stylex.props(styles.mutedCompact)}>Cleared</span>}
                <Button
                  variant="destructive"
                  size="pill"
                  onClick={() => {
                    setClearFailed(false);
                    setConfirmClear(true);
                  }}
                >
                  Clear Lasso data
                </Button>
              </>
            )}
            {clearFailed && (
              <span aria-live="polite" {...stylex.props(styles.errorTextCompact)}>
                Could not clear all data. Try again.
              </span>
            )}
          </div>
        </Section>
      </main>
      <div role="status" {...stylex.props(styles.savedDock)}>
        {savedTick > 0 && <span {...stylex.props(styles.savedPill)}>Saved</span>}
      </div>
    </div>
  );
}

function RailItem({
  label,
  target,
  active,
  onActivate,
}: {
  label: string;
  target: string;
  active: boolean;
  onActivate: () => void;
}) {
  return (
    <button
      type="button"
      aria-current={active ? "true" : undefined}
      onClick={() => {
        onActivate();
        document.getElementById(target)?.scrollIntoView?.({ behavior: "smooth", block: "start" });
      }}
      {...stylex.props(
        styles.railButton,
        active ? styles.railButtonActive : styles.railButtonInactive,
      )}
    >
      {label}
    </button>
  );
}

function Section({
  title,
  id,
  helper,
  badge,
  children,
}: {
  title: string;
  id?: string;
  helper?: string;
  badge?: string;
  children: ComponentChildren;
}) {
  return (
    <Card id={id} sx={styles.cardScrollMt}>
      <CardHeader>
        <div {...stylex.props(styles.rowBetween)}>
          <CardTitle id={id ? `${id}-title` : undefined}>{title}</CardTitle>
          {badge && <Badge variant="success">{badge}</Badge>}
        </div>
        {helper && <CardDescription>{helper}</CardDescription>}
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

function Sub({
  heading,
  sx,
  children,
}: {
  heading: string;
  class?: string;
  sx?: stylex.StyleXStyles;
  children: ComponentChildren;
}) {
  return (
    <div {...stylex.props(styles.subContainer, sx)}>
      <h3 {...stylex.props(styles.subHeading)}>{heading}</h3>
      <p {...stylex.props(styles.mutedCompact)}>{children}</p>
    </div>
  );
}
