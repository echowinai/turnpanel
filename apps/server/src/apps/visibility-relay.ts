import { createHash } from "node:crypto";

/**
 * The host's third script in every served app page (apps.md §2), ahead of the app's code: it tells the app when it
 * is out of sight. The UI keeps an app it has opened warm in the background (hidden, so its form input, scroll and
 * in-memory state survive the person going elsewhere), and a frame the UI hides is still a live page whose own
 * `document.hidden` only follows the browser tab. So `AppFrame` sends `tp:visibility` each time the frame is shown or
 * hidden (and when it loads), and this script makes the page see it as it would a background tab:
 *
 * - `document.hidden` and `document.visibilityState` say hidden while the host hides the frame (or the tab is in the
 *   background), and `visibilitychange` fires on the document whenever that changes, so an app pauses its polling
 *   with the standard API.
 * - `requestAnimationFrame` callbacks wait until the frame is shown again (and can still be cancelled meanwhile), so
 *   an animation loop stops drawing.
 * - CSS animations are paused (`html[data-tp-hidden]`, a constructed sheet, since the page's policy only allows its
 *   own style element), and audio or video the app was playing pauses and resumes with it.
 *
 * Injected when the page is served, so apps built before it get it too. Plain ES2017 with nothing to import, allowed
 * by its hash.
 */
export const VISIBILITY_RELAY_JS = `(function () {
  var hostHidden = false, hidden = false;
  var proto = typeof Document === "function" ? Document.prototype : null;
  var own = function (name) {
    var d = proto && Object.getOwnPropertyDescriptor(proto, name);
    return d && d.get ? d.get : null;
  };
  var tabHidden = own("hidden");
  var tab = function () { return tabHidden ? tabHidden.call(document) === true : false; };
  try {
    Object.defineProperty(document, "hidden", { configurable: true, get: function () { return hidden; } });
    Object.defineProperty(document, "visibilityState", {
      configurable: true, get: function () { return hidden ? "hidden" : "visible"; }
    });
  } catch (e) {}
  var raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame.bind(window) : null;
  var caf = typeof cancelAnimationFrame === "function" ? cancelAnimationFrame.bind(window) : null;
  var waiting = {}, moved = {}, count = 0, next = -1;
  if (raf && caf) {
    window.requestAnimationFrame = function (cb) {
      if (!hidden) return raf(cb);
      if (count >= 1000) return 0;
      var id = next--;
      waiting[id] = cb;
      count++;
      return id;
    };
    window.cancelAnimationFrame = function (id) {
      if (typeof id === "number" && id < 0) {
        if (waiting[id]) { delete waiting[id]; count--; }
        else if (moved[id] !== undefined) { caf(moved[id]); delete moved[id]; }
        return;
      }
      caf(id);
    };
  }
  var flush = function () {
    var all = waiting;
    waiting = {};
    count = 0;
    Object.keys(all).forEach(function (key) {
      var cb = all[key];
      moved[key] = raf(function (t) { delete moved[key]; cb(t); });
    });
  };
  var sheet = null;
  try {
    sheet = new CSSStyleSheet();
    sheet.replaceSync("html[data-tp-hidden] *, html[data-tp-hidden] *::before, html[data-tp-hidden] *::after" +
      " { animation-play-state: paused !important; }");
    document.adoptedStyleSheets = document.adoptedStyleSheets.concat([sheet]);
  } catch (e) {}
  var paused = [];
  var media = function (hide) {
    if (hide) {
      var playing = document.querySelectorAll ? document.querySelectorAll("audio, video") : [];
      for (var i = 0; i < playing.length; i++) {
        if (!playing[i].paused) { paused.push(playing[i]); playing[i].pause(); }
      }
    } else {
      var again = paused;
      paused = [];
      again.forEach(function (el) { var p = el.play(); if (p && p.catch) p.catch(function () {}); });
    }
  };
  var update = function (fromTab) {
    var now = hostHidden || tab();
    if (now === hidden) return false;
    hidden = now;
    var root = document.documentElement;
    if (root) {
      if (hidden) root.setAttribute("data-tp-hidden", "");
      else root.removeAttribute("data-tp-hidden");
    }
    media(hidden);
    if (!hidden && raf) flush();
    if (!fromTab) document.dispatchEvent(new Event("visibilitychange"));
    return true;
  };
  // The tab's own changes: the browser's event goes on to the app after this, by then telling the truth. One that
  // changes nothing the app sees (the tab coming back while the frame is still hidden) stops here.
  document.addEventListener("visibilitychange", function (e) {
    if (e.isTrusted && !update(true)) e.stopImmediatePropagation();
  }, true);
  addEventListener("message", function (e) {
    var d = e.data;
    if (e.source !== parent || !d || d.type !== "tp:visibility" || typeof d.visible !== "boolean") return;
    hostHidden = !d.visible;
    update(false);
  });
  if (tab()) update(true);
})();`;

/** The CSP source that lets exactly this script run. */
export const VISIBILITY_RELAY_HASH = `sha256-${createHash("sha256").update(VISIBILITY_RELAY_JS).digest("base64")}`;
