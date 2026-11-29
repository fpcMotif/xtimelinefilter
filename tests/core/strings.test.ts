import { describe, expect, it } from "bun:test";

import * as S from "@/core/strings";

// The product story's "Canonical strings (implement verbatim)" — each case below
// pins one numbered canonical string so copy drift fails loudly.
describe("canonical strings", () => {
  it("1 — picker header counts people, not posts", () => {
    expect(S.pickerHeader([{ screenName: "jane" }])).toBe("Add @jane to a List");
    expect(S.pickerHeader([{ screenName: "a" }, { screenName: "b" }, { screenName: "c" }])).toBe(
      "Add 3 people to a List",
    );
  });

  it("2 — input placeholder", () => {
    expect(S.SEARCH_PLACEHOLDER).toBe("Search Lists");
  });

  it("3 — success toast and its actions", () => {
    expect(S.addedLine(3, "Design Folks")).toBe("Added 3 to Design Folks");
    expect(S.VIEW_LIST).toBe("View List");
    expect(S.UNDO).toBe("Undo");
  });

  it("4 — idempotent line 2", () => {
    expect(S.alreadyInLine(1)).toBe("1 was already in the List");
    expect(S.alreadyInLine(2)).toBe("2 were already in the List");
  });

  it("5 — protected author", () => {
    expect(S.protectedLine("handle")).toBe("@handle is protected and can't be added");
  });

  it("6 — rate limit title and line", () => {
    expect(S.RATE_LIMIT_TITLE).toBe("X rate limit reached");
    expect(S.rateLimitLine(4, 6, 12)).toBe("Added 4 · 6 still selected — try again in 12 min");
    expect(S.rateLimitLine(4, 6, null)).toBe(
      "Added 4 · 6 still selected — try again in a few minutes",
    );
  });

  it("7 — picker error states", () => {
    expect(S.PICKER_ERROR_TITLE).toBe("Couldn't load your Lists");
    expect(S.PICKER_ERROR_LOGGED_OUT).toBe("You may be logged out of X");
    expect(S.RETRY).toBe("Retry");
    expect(S.PICKER_ERROR_RATE_LIMITED).toBe("X rate limited Lasso — try again in a few minutes");
  });

  it("8 — true empty state", () => {
    expect(S.EMPTY_TITLE).toBe("You don't have any Lists yet");
    expect(S.EMPTY_BODY).toBe("Lists let you group people on X");
    expect(S.EMPTY_CTA).toBe("Create a List on X");
  });

  it("9 — no-match state", () => {
    expect(S.noMatchLine("des")).toBe('No Lists match "des"');
    expect(S.CLEAR_SEARCH).toBe("Clear search");
    expect(S.createOnX("des")).toBe('Create "des" on X');
  });

  it("10 — no-target nudge", () => {
    expect(S.NO_TARGET_NUDGE).toBe("Hover a post first — or press j to focus one");
  });

  it("10b — saving into a Folder", () => {
    expect(S.savedToFolderLine("Research")).toBe("Saved to Research");
    expect(S.alreadyInFolderLine("Research")).toBe("Already in Research");
    expect(S.SAVE_FAILED).toBe("Couldn't save this post");
    expect(S.CANNOT_SAVE_POST).toBe("Can't save this post — X exposed no link for it");
    expect(S.NO_DEFAULT_FOLDER).toBe("No default Folder set — choose one in Options");
    expect(S.SEEDED_FOLDER_NAME).toBe("Saved");
  });

  it("10b2 — Folder Picker", () => {
    expect(S.FOLDER_PICKER_TITLE).toBe("Save to a Folder");
    expect(S.FOLDER_PICKER_SEARCH).toBe("Search Folders");
    expect(S.FOLDER_PICKER_EMPTY_TITLE).toBe("You don't have any Folders yet");
    expect(S.FOLDER_PICKER_EMPTY_BODY).toBe("Create one in Options to start filing posts");
    expect(S.FOLDER_PICKER_ERROR_TITLE).toBe("Couldn't load your Folders");
    expect(S.FOLDER_PICKER_ERROR_UNKNOWN).toBe("Something went wrong — try again");
    expect(S.FOLDER_PICKER_NO_MATCH("des")).toBe('No Folders match "des"');
    expect(S.FOLDER_PICKER_FOOTER).toBe("↑↓ Navigate · Enter Save · Esc Dismiss");
    expect(S.FOLDER_PICKER_LIST_LABEL).toBe("Your Folders");
    expect(S.FOLDER_PICKER_HOLDING_LABEL).toBe("Already in this Folder");
    expect(S.SAVE_POST_LABEL).toBe("Save post to a Folder");
  });

  it("10d — Folder contents browser", () => {
    expect(S.FOLDER_CONTENTS_BACK).toBe("Back to Folders");
    expect(S.FOLDER_CONTENTS_EMPTY).toBe("This Folder has no saved posts yet.");
    expect(S.FOLDER_CONTENTS_ERROR).toBe("Couldn't load this Folder's posts.");
    expect(S.folderContentsOpenOriginal("x")).toBe("Open on X");
    expect(S.folderContentsOpenOriginal("threads")).toBe("Open on Threads");
    expect(S.folderContentsOpenOriginal("instagram")).toBe("Open on Instagram");
    expect(S.folderContentsOpenOriginal(null)).toBe("Open original post");
    expect(S.FOLDER_CONTENTS_LOAD_MORE).toBe("Load more");
  });

  it("10c — the popup's Saved row counts posts, not people", () => {
    expect(S.SAVED_EMPTY).toBe("No saved posts yet");
    expect(S.savedPostsCountLine(1)).toBe("1 post");
    expect(S.savedPostsCountLine(2)).toBe("2 posts");
    expect(S.savedPostsCountLine(1204)).toBe("1,204 posts");
    expect(S.folderCountLine(1)).toBe("1 Folder");
    expect(S.folderCountLine(12)).toBe("12 Folders");
    // Same count, two units: Saved counts posts, assignment counts people —
    // the module header amendment pins that the two are never unified.
    expect(S.savedPostsCountLine(3)).toBe("3 posts");
    expect(S.peopleSelected(3)).toBe("3 people selected");
  });

  it("11 — mute confirmation and failure", () => {
    expect(S.mutedLine("jane")).toBe("Muted @jane");
    expect(S.muteFailedLine("jane")).toBe("Couldn't mute @jane");
  });

  it("12 — select-mode bar", () => {
    expect(S.SELECT_MODE_BAR).toBe("Select mode · click posts or press s · c when done");
  });

  it("13 — post-assign tip", () => {
    expect(S.POST_ASSIGN_TIP).toBe("Tip: Alt+L on a hovered post does this without the mouse");
  });

  it("14 — select-mode nudge", () => {
    expect(S.SELECT_MODE_NUDGE).toBe("Tip: press c to select by clicking posts");
  });

  it("15 — trust line", () => {
    expect(S.TRUST_LINE).toBe(
      "Lasso never sends your X session credentials to the Mirror. Mirror sync is off until you configure it.",
    );
  });

  it("16 — wake toast", () => {
    expect(S.WAKE_TOAST).toBe("Lasso is awake on this tab");
  });

  it("17 — progress and stop", () => {
    expect(S.progressLine(2, 5, "Design Folks")).toBe("Adding 2 of 5 to Design Folks…");
    expect(S.STOP).toBe("Stop");
    expect(S.afterStopLine(2, 3)).toBe("2 added · 3 still selected");
  });

  it("18 — unit tooltip", () => {
    expect(S.UNIT_TOOLTIP).toBe("Lasso adds people to Lists, not posts.");
  });

  it("19 — selector health", () => {
    expect(S.SELECTOR_HEALTH).toBe(
      "Lasso can't read the timeline — X may have changed. Check for an update.",
    );
  });

  it("20 — shortcuts footer", () => {
    expect(S.SHORTCUTS_FOOTER).toBe(
      "j and k move between posts — those are X's own shortcuts. Lasso never overrides them. Lasso only claims the Alt chords listed above on keydown; bare Alt and Alt+hover stay free for other extensions.",
    );
  });
});

describe("derived copy", () => {
  it("counts people with the right plural and tabular grouping", () => {
    expect(S.peopleSelected(1)).toBe("1 person selected");
    expect(S.peopleSelected(7)).toBe("7 people selected");
    expect(S.peopleSelected(1204)).toBe("1,204 people selected");
  });

  it("formats member counts like X does", () => {
    expect(S.memberCountLabel(1204)).toBe("1,204 members");
    expect(S.memberCountLabel(1)).toBe("1 member");
  });

  it("partial-failure title appends the failed count", () => {
    expect(S.addedPartialLine(2, "Design Folks", 1)).toBe("Added 2 to Design Folks · 1 failed");
  });

  it("total failure title", () => {
    expect(S.NOTHING_ADDED).toBe("Nothing was added");
  });

  it("not-interested confirmation", () => {
    expect(S.HIDDEN_LINE).toBe("Hidden — told X you're not interested");
  });

  it("picker footer legend includes the selection count", () => {
    expect(S.pickerFooterLegend(1)).toBe("↑↓ Navigate · Enter Add · Esc Dismiss · 1 selected");
    expect(S.pickerFooterLegend(7)).toBe("↑↓ Navigate · Enter Add · Esc Dismiss · 7 selected");
  });

  it("welcome card copy", () => {
    expect(S.WELCOME_TITLE).toBe("Lasso is ready");
    expect(S.WELCOME_ROWS).toEqual([
      "Hover any post and press Alt+L to file its author into a List",
      "Press s to select many people, then add them all at once",
      "Press ? anytime to see every shortcut",
    ]);
    expect(S.WELCOME_CTA).toBe("Try select mode");
    expect(S.WELCOME_SKIP).toBe("Skip");
  });

  it("first-hover tooltip", () => {
    expect(S.FIRST_HOVER_TIP).toBe("Select — then add everyone to a List at once.");
  });

  it("minutes until a rate-limit reset, never below 1", () => {
    const now = Date.UTC(2026, 0, 1, 12, 0, 0);
    expect(S.minutesUntil(Math.floor(now / 1000) + 12 * 60, now)).toBe(12);
    expect(S.minutesUntil(Math.floor(now / 1000) + 30, now)).toBe(1);
    expect(S.minutesUntil(Math.floor(now / 1000) - 30, now)).toBe(1);
  });

  it("formats a tabular count with thousands separators", () => {
    expect(S.formatCount(1204)).toBe("1,204");
    expect(S.formatCount(0)).toBe("0");
  });

  it("hide / remove / unmute / block confirmations and failures", () => {
    expect(S.hideFailedLine).toBe("Couldn't hide that post");
    expect(S.removedLine(3, "Design Folks")).toBe("Removed 3 from Design Folks");
    expect(S.unmutedLine("jane")).toBe("Unmuted @jane");
    expect(S.blockedLine("jane")).toBe("Blocked @jane");
    expect(S.blockFailedLine("jane")).toBe("Couldn't block @jane");
  });

  it("settings / popup copy and remaining canonical constants", () => {
    expect(S.PICKER_ERROR_UNKNOWN).toBe("X didn't respond — try again");
    expect(S.CREATE_LIST_URL).toBe("https://x.com/i/lists/create");
    expect(S.SHORTCUTS_TITLE).toBe("Keyboard shortcuts");
    expect(S.PRIVACY_LINE).toBe(
      "Lasso keeps your X session credentials between your browser and X. With Mirror configured, it sends its device key, Owner/List catalog, membership snapshots, and assignment audit events to your Convex deployment.",
    );
    expect(S.POPUP_ACTIVE).toBe("Active on x.com");
    expect(S.POPUP_ASLEEP).toBe("Asleep — click to wake");
  });
});
