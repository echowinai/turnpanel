import { createHash } from "node:crypto";

/**
 * The host's second script in every served app page (apps.md §2), ahead of the app's code: it relays TurnPanel's
 * own keyboard shortcuts. An app runs in an opaque-origin iframe, so while focus is inside it a key press never
 * reaches the TurnPanel window's shortcut handler and Mod+. or Mod+B did nothing on an app screen.
 *
 * Only the chords the host lists (`tp:shortcut-keys`, sent by `AppFrame` from the shortcut registry, with the
 * person's own rebinding) are relayed, and only ones held with Command, Control or Alt, so plain typing always stays
 * with the app. A chord that only works outside text fields is left alone while one has focus. The app keeps a key
 * it handles itself: one it called `preventDefault` or `stopPropagation` on before the event reached the window. A
 * relayed key is stopped here (so the browser's own meaning, such as printing for Mod+P, doesn't happen as well)
 * and goes to the parent as `tp:shortcut` (`RelayedKey` in `@turnpanel/app-sdk/protocol`).
 *
 * Matching follows `apps/ui/src/shell/shortcuts.ts` (`matches`): `Mod` is Command on a Mac and Control elsewhere,
 * letters and digits read the physical key, as does punctuation held with Option alone (Option+period is "≥" on a
 * Mac), and Shift isn't compared for a symbol. Injected when the page is
 * served, so apps built before it get it too. Plain ES2017 with nothing to import, allowed by its hash.
 *
 * It also says, at most once a second, that the person is typing (`tp:typing`, with no key in it), so the host can
 * wait for a pause before it reloads the app on a new build.
 */
export const KEY_RELAY_JS = `(function () {
  var chords = [], mac = false;
  addEventListener("message", function (e) {
    var d = e.data;
    if (e.source !== parent || !d || d.type !== "tp:shortcut-keys" || !Array.isArray(d.chords)) return;
    mac = d.mac === true;
    chords = d.chords.filter(function (c) {
      return c && typeof c.binding === "string" && /^(Mod|Ctrl|Alt)\\+/.test(c.binding);
    });
  });
  var typing = function (el) {
    return !!el && el.nodeType === 1 &&
      (el.isContentEditable === true || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
  };
  var PUNCTUATION = {
    Comma: ",", Period: ".", Slash: "/", Semicolon: ";", Quote: "'", BracketLeft: "[", BracketRight: "]",
    Backslash: "\\\\", Minus: "-", Equal: "=", Backquote: "\\\`"
  };
  var keyOf = function (e) {
    var m = e.code ? /^(?:Key([A-Z])|Digit([0-9]))$/.exec(e.code) : null;
    if (m) return m[1] || m[2];
    var mark = PUNCTUATION[e.code];
    if (e.altKey && !e.shiftKey && typeof mark === "string") return mark;
    if (e.key === " " || e.code === "Space") return "Space";
    if (e.key === "+") return "Plus";
    return e.key.length === 1 ? e.key.toUpperCase() : e.key;
  };
  var matches = function (e, binding) {
    var parts = binding.split("+");
    var key = parts[parts.length - 1];
    var symbol = key.length === 1 && !/[A-Za-z0-9]/.test(key);
    var want = {}, have = {}, size = 0, n = 0, k;
    for (var i = 0; i < parts.length - 1; i++) {
      var p = !mac && parts[i] === "Ctrl" ? "Mod" : parts[i];
      if (symbol && p === "Shift") continue;
      want[p] = true;
    }
    if (mac) { if (e.metaKey) have.Mod = true; if (e.ctrlKey) have.Ctrl = true; }
    else { if (e.ctrlKey) have.Mod = true; if (e.metaKey) have.Meta = true; }
    if (e.altKey) have.Alt = true;
    if (e.shiftKey && !symbol) have.Shift = true;
    for (k in want) { size++; if (!have[k]) return false; }
    for (k in have) n++;
    return size === n && keyOf(e) === (key.length === 1 ? key.toUpperCase() : key);
  };
  var typed = 0;
  var activity = function () {
    var now = Date.now();
    if (now - typed < 1000) return;
    typed = now;
    parent.postMessage({ type: "tp:typing" }, "*");
  };
  addEventListener("input", activity, true);
  addEventListener("keydown", function (e) {
    if (typing(e.target)) activity();
    if (e.defaultPrevented || e.isComposing || (e.getModifierState && e.getModifierState("AltGraph")) || typeof e.key !== "string") return;
    if (!e.metaKey && !e.ctrlKey && !e.altKey) return;
    var inField = typing(e.target);
    for (var i = 0; i < chords.length; i++) {
      if (inField && chords[i].inInput !== true) {
        var el = e.target;
        var editor = el.closest && el.closest('[contenteditable="true"]');
        var empty = /^(INPUT|TEXTAREA)$/.test(el.tagName) ? el.value === "" : editor && editor.textContent === "";
        if (chords[i].emptyInput !== true || !empty) continue;
      }
      if (!matches(e, chords[i].binding)) continue;
      e.preventDefault();
      parent.postMessage({
        type: "tp:shortcut", key: e.key, code: typeof e.code === "string" ? e.code : "",
        metaKey: !!e.metaKey, ctrlKey: !!e.ctrlKey, altKey: !!e.altKey, shiftKey: !!e.shiftKey
      }, "*");
      return;
    }
  });
})();`;

/** The CSP source that lets exactly this script run. */
export const KEY_RELAY_HASH = `sha256-${createHash("sha256").update(KEY_RELAY_JS).digest("base64")}`;
