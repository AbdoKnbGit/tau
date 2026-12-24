/**
 * Proof-of-effect receipts.
 *
 * WHY THIS EXISTS: a browser action that does nothing looks exactly like one
 * that worked. An observed failure mode in a competing agent: three page-script
 * cells in a row returned no output, each one indistinguishable from success,
 * so the model concluded the tool was broken and abandoned it — then described
 * a UI it had never rendered. Every action here reports observed changes,
 * or that none were detected in the sampled state.
 *
 * The probe is one `Runtime.evaluate` with no round-trips of its own: document
 * identity, URL, scroll position, and a bounded signature over the interactive
 * DOM. Document identity is a marker minted into the page's JS context, so a
 * navigation (which replaces that context) shows up as a new id for free.
 */

import { PAGE_WATCH_JS } from "./pageWatch.js";

/** One cheap sample of the page, taken before and after an action. */
export interface PageStateSnapshot {
  /** Per-document marker; a fresh JS context (navigation/reload) mints a new one. */
  docId: string;
  url: string;
  title: string;
  /** Count of interactive elements matched by the probe selector. */
  elements: number;
  /** FNV-1a over the first N interactive elements' identity + label + state. */
  sig: string;
  /** Length of body innerText, so a text-only re-render still registers. */
  textLen: number;
  scrollY: number;
  readyState: string;
  /** State of the element the action targeted ("gone" once it left the page). */
  target?: string;
  /** Hash of the visible text, without areas that change on their own. */
  text?: string;
  /** Which control holds the keyboard focus, by position. */
  focus?: number;
  /** Lines of text that were not on the page when the action began. */
  fresh?: string[];
  /** Where a large canvas is on screen, or a small one that was pressed: only a picture can tell whether it changed. */
  canvas?: string;
  /** What is selected, or where the caret stands in a text; its first number is the length of the selection. */
  marked?: string;
  /** What only looks different since the action, in a few words; '' when no words say it. */
  look?: string;
  /** How far the pressed element is from where it was pressed, and how much it grew: right, down, wide, high. */
  moved?: number[];
  /** Films and sounds, and the page's clock in seconds. */
  media?: MediaState[];
  clock?: number;
  /** A part of the page changes on its own and was left out of this sample. */
  live?: boolean;
  /** Another program that the page wanted to open (`zoommtg://…`) and was kept from. */
  asked?: string;
  /** The field for which the browser did not send a form, and its reason. */
  unsent?: UnsentForm;
  /** How many key presses this page has heard; unknown while a frame has the keyboard. */
  keys?: number;
  /**
   * Hash of a picture of such a page. Compared here, never shown to a model.
   * Before an action only when the page had been seen to stand still: a drawing
   * that moves by itself proves nothing.
   */
  pixels?: string;
}

export interface UnsentForm {
  /** The number of the field, or its name when it was never listed. */
  field: string;
  /** In the browser's own words and language. */
  why: string;
  /** The browser went to the field and shows the reason there; otherwise only the page asked. */
  shown: boolean;
}

/** One film or sound: what its keys and buttons change. */
export interface MediaState {
  id: number;
  kind: "video" | "audio";
  paused: boolean;
  /** In percent; 0 when muted. */
  volume: number;
  rate: number;
  at: number;
  loop: boolean;
}

/** What changed between two snapshots. */
export interface ActionEffect {
  step: number;
  ms: number;
  url: string;
  urlChanged: boolean;
  docChanged: boolean;
  domChanged: boolean;
  scrolled: boolean;
  elementsBefore?: number;
  elementsAfter?: number;
  /** The keyboard focus went to another control. */
  focusMoved?: boolean;
  /** Nothing changed, but parts that change on their own were not compared. */
  live?: boolean;
  /** A canvas page that stood still looks different. */
  drawingChanged?: boolean;
  /** Only the look is different, like a colour, a picture or an icon: what of it, if words say so. */
  look?: string;
  /** Nothing else changed, and the picture of a canvas page could not be compared. */
  drawingUnknown?: boolean;
  /** What happened to films and sounds, in words. */
  media?: string;
  /** Text was selected, or the caret went elsewhere in it. */
  marked?: "text selected" | "caret moved";
  /** Where the dragged element went, in words. */
  moved?: string;
  /** The new name of the element that was pressed. */
  renamed?: string;
  /** Another program that the page wanted to open and was kept from. */
  asked?: string;
  /** The field for which the browser did not send a form, and its reason. */
  unsent?: UnsentForm;
  /** The keys that were sent never reached the page. */
  unheard?: boolean;
  /** Text that appeared with this action. */
  fresh?: string[];
  /** The page after the action, as one string: equal strings mean the same state. */
  state?: string;
  /** True only for a mutating action that changed nothing observable. */
  noop: boolean;
  /** Set when the before/after sample could not be taken (browser starting, tab gone). */
  unverified?: string;
}

/**
 * Actions expected to change the page. A no-op verdict on `observe` or
 * `console` would be noise — of course they changed nothing.
 */
const MUTATING_ACTIONS = new Set([
  "navigate",
  "click",
  "fill",
  "type",
  "press",
  "hover",
  "scroll",
  "drag",
  "upload",
  "eval",
  "dismiss",
  "back",
  "forward",
  "reload",
  "get",
  "flow",
]);

export function isMutatingAction(action: string): boolean {
  return MUTATING_ACTIONS.has(action);
}

/**
 * One expression, evaluated in the page, returning a {@link PageStateSnapshot}.
 * Never throws: a page that blocks property access still yields a usable
 * sample, and total failure returns null rather than breaking the action.
 *
 * The signature covers each control's state as well as its text, so ticking a
 * checkbox or pressing a toggle registers as a change. With `targetRef` the
 * sample also carries the state of the element the action is aimed at, which
 * catches a toggle the page-wide signature cannot see (past its cap, or inside
 * a shadow root).
 */
export type SamplePhase = "begin" | "so far" | "end";

export function buildStateProbeScript(targetRef?: number, phase?: SamplePhase): string {
  const begin = phase === "begin";
  const target = Number.isSafeInteger(targetRef) && Number(targetRef) >= 0 ? Number(targetRef) : -1;
  return `(function(){
  ${begin ? `try { ${PAGE_WATCH_JS} tauWatch.mark(); } catch (e) {}` : ""}
  try {
    var d = document;
    if (!window.__tauDocId) {
      window.__tauDocId = 'd' + Math.random().toString(36).slice(2, 10);
    }
    var SEL = 'a[href],button,input,select,textarea,summary,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="checkbox"],[role="radio"],[role="switch"],[onclick],[contenteditable=""],[contenteditable="true"]';
    var nodes = [];
    try { nodes = Array.prototype.slice.call(d.querySelectorAll(SEL)); } catch (e) { nodes = []; }
    // Controls and text inside open shadow roots count too.
    var shadowText = 0;
    var films = [];
    var filmsIn = function (scope) {
      try { films = films.concat(Array.prototype.slice.call(scope.querySelectorAll('video,audio'), 0, 50)); } catch (e) {}
    };
    filmsIn(d);
    var scan = function (scope, depth) {
      var all = [];
      try { all = scope.querySelectorAll('*'); } catch (e) { return; }
      for (var a = 0; a < all.length && a < 20000; a++) {
        var root = all[a] && all[a].shadowRoot;
        if (!root) continue;
        try { nodes = nodes.concat(Array.prototype.slice.call(root.querySelectorAll(SEL))); } catch (e) {}
        try { shadowText += String(root.textContent || '').length; } catch (e) {}
        filmsIn(root);
        if (depth < 8) scan(root, depth + 1);
      }
    };
    scan(d, 0);
    var stateOf = function (el) {
      var attr = function (name) {
        try { return el.getAttribute ? (el.getAttribute(name) || '') : ''; } catch (e) { return ''; }
      };
      var open = '';
      try {
        if (String(el.tagName || '').toUpperCase() === 'SUMMARY' && el.parentElement && el.parentElement.open) open = 'o';
      } catch (e) {}
      return (el.checked ? 'c' : '') + attr('aria-checked') + attr('aria-pressed') + attr('aria-expanded') + attr('aria-selected') + open + attr('aria-label').slice(0, 60);
    };
    var describe = function (el) {
      return (el.tagName || '') + '|' + (el.id || '') + '|'
        + String(el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40) + '|'
        + (el.disabled ? '1' : '0') + '|'
        + (el.value == null ? '' : String(el.value).slice(0, 20)) + '|'
        + stateOf(el);
    };
    var total = nodes.length;
    var cap = total < 2000 ? total : 2000;
    var h = 2166136261;
    for (var i = 0; i < cap; i++) {
      var part = '';
      try { part = describe(nodes[i]); } catch (e) { part = 'x'; }
      for (var j = 0; j < part.length; j++) {
        h ^= part.charCodeAt(j);
        h = Math.imul(h, 16777619) >>> 0;
      }
    }
    var target;
    if (${target} >= 0) {
      try {
        var reg = window.__tauRefState;
        var el = reg && reg.document === d && reg.idToElement && reg.idToElement.get(${target});
        target = el && el.isConnected ? describe(el) : 'gone';
      } catch (e) { target = undefined; }
    }
    var watch = window.__tauWatch && window.__tauWatch.doc === d ? window.__tauWatch : null;
    var shown = '';
    var read = null;
    try { read = watch ? watch.read() : null; shown = read ? read.text : (d.body && d.body.innerText ? d.body.innerText : ''); } catch (e) { shown = ''; }
    var look;
    try { if (watch && ${phase === "end" || phase === "so far"}) look = watch.looked(); } catch (e) {}
    var textLen = shown.length;
    var th = 2166136261;
    for (var c = 0; c < textLen; c++) th = Math.imul(th ^ shown.charCodeAt(c), 16777619) >>> 0;
    var fresh;
    if (watch) {
      try {
        var rows = read ? read.lines : [], known = watch.lines, now = new Set();
        if (!${begin} && known) fresh = [];
        for (var n = 0; n < rows.length; n++) {
          var row = rows[n].replace(/\\s+/g, ' ').trim();
          if (!row) continue;
          if (fresh && fresh.length < 2000 && !known.has(row) && !now.has(row)) fresh.push({ row: row.slice(0, 200), rank: watch.rank(read.blocks[n]) });
          now.add(row);
        }
        if (${begin}) watch.lines = now;
        else if (${phase === "end"}) watch.rest();
        // What came up in front is what the action did; what loaded further down is not.
        if (fresh) fresh = fresh.sort(function (a, b) { return a.rank - b.rank; }).slice(0, 40).map(function (one) { return one.row; });
      } catch (e) { fresh = undefined; }
    }
    var active = d.activeElement;
    for (var g = 0; active && active.shadowRoot && active.shadowRoot.activeElement && g < 8; g++) active = active.shadowRoot.activeElement;
    var pressed = watch && (watch.held || watch.pressed);
    var writes = !!active && (active.isContentEditable || (active.matches && active.matches('textarea,select,input:not([type=button]):not([type=submit]):not([type=reset]):not([type=image]):not([type=checkbox]):not([type=radio])')));
    var pressedItself = !!pressed && !!active && active !== d.body && !writes && (active === pressed || active.contains(pressed) || pressed.contains(active));
    var marked = '';
    try {
      if (writes && typeof active.selectionStart === 'number') {
        marked = (active.selectionEnd - active.selectionStart) + '|' + active.selectionStart;
      } else {
        // A press on plain text also moves an invisible caret; that proves nothing.
        var picked = d.getSelection();
        if (picked && picked.rangeCount && (writes || !picked.isCollapsed)) {
          marked = String(picked).length + '|' + picked.anchorOffset + '|' + picked.focusOffset + '|' + String((picked.focusNode && picked.focusNode.textContent) || '').slice(0, 40);
        }
      }
    } catch (e) {}
    var moved;
    try {
      var grips = (watch && watch.grip) || [];
      for (var q = 0; q < grips.length && !moved; q++) {
        var was = grips[q].box, place = grips[q].el.isConnected && grips[q].el.getBoundingClientRect();
        var by = place && [place.left - was.left, place.top - was.top, place.width - was.width, place.height - was.height].map(Math.round);
        // The page may have scrolled under it, which is no move of its own.
        var slid = by && !by[2] && !by[3] && Math.abs(by[0] + scrollX - grips[q].x) < 2 && Math.abs(by[1] + scrollY - grips[q].y) < 2;
        if (by && !slid && by.some(function (n) { return Math.abs(n) > 1; })) moved = by;
      }
    } catch (e) {}
    var canvas;
    try {
      var drawings = d.querySelectorAll('canvas'), held = watch && watch.touched;
      var noteCanvas = function (one, least) {
        var box = one.getBoundingClientRect();
        if (box.width * box.height > least && box.bottom > 0 && box.top < innerHeight) canvas = [box.left, box.top, box.width, box.height].map(Math.round).join();
      };
      for (var k = 0; k < drawings.length && k < 50 && !canvas; k++) noteCanvas(drawings[k], innerWidth * innerHeight * 0.15);
      // A field for a signature is small, but it was pressed.
      if (!canvas && held && held.tagName === 'CANVAS' && held.isConnected) noteCanvas(held, 0);
    } catch (e) { canvas = undefined; }
    var media = [];
    try {
      for (var f = 0; watch && f < films.length && media.length < 8; f++) {
        var film = films[f], isFilm = film.tagName === 'VIDEO', at = film.getBoundingClientRect();
        if (!(film.currentSrc || film.srcObject) || (isFilm && (at.width < 150 || at.bottom <= 0 || at.top >= innerHeight))) continue;
        if (!watch.films.has(film)) watch.films.set(film, ++watch.filmCount);
        media.push({ id: watch.films.get(film), kind: isFilm ? 'video' : 'audio', paused: film.paused, volume: film.muted ? 0 : Math.round(film.volume * 100), rate: film.playbackRate, at: film.currentTime, loop: film.loop });
      }
    } catch (e) {}
    var unsent;
    try {
      var wrong = ((watch && watch.invalid) || []).filter(function (one) { return !one.event.defaultPrevented && one.field.validationMessage; });
      var gone = wrong.filter(function (one) { return one.field.getRootNode().activeElement === one.field; })[0], one = gone || wrong[0];
      if (one) {
        var ref = window.__tauRefState && window.__tauRefState.elementToId.get(one.field), label = one.field.labels && one.field.labels[0];
        unsent = { field: ref === undefined ? '"' + String((label && label.innerText) || one.field.name || one.field.type).replace(/\\s+/g, ' ').trim().slice(0, 60) + '"' : '@' + ref, why: one.field.validationMessage.slice(0, 200), shown: !!gone };
      }
    } catch (e) {}
    var door = window.__tauDoor;
    try { door = top.__tauDoor || door; } catch (e) {}
    var asked = (door && door.asked) || undefined;
    if (asked) door.asked = '';
    return {
      asked: asked,
      unsent: unsent,
      keys: window.__tauDoor && !(active && /^I?FRAME$/.test(active.tagName)) ? window.__tauDoor.keys : undefined,
      text: th.toString(36),
      // A pressed button always takes the focus itself; that proves nothing.
      focus: pressedItself ? -2 : nodes.indexOf(active),
      fresh: fresh,
      canvas: canvas,
      marked: marked || undefined,
      look: look,
      moved: moved,
      media: media.length ? media : undefined,
      clock: performance.now() / 1000,
      live: (!!watch && watch.busy.size > 0) || undefined,
      docId: window.__tauDocId,
      url: location.href,
      title: d.title || '',
      elements: total,
      sig: h.toString(36),
      textLen: textLen + shadowText,
      scrollY: Math.round(window.scrollY || 0),
      readyState: d.readyState || '',
      target: target
    };
  } catch (e) {
    return null;
  }
})()`;
}

export const STATE_PROBE_SCRIPT = buildStateProbeScript();

/** What an action did to the films and sounds of the page. */
function mediaChange(before: PageStateSnapshot, after: PageStateSnapshot): string | undefined {
  const time = (at: number) => `${Math.floor(at / 60)}:${String(Math.floor(at % 60)).padStart(2, "0")}`;
  const said = (after.media ?? []).flatMap((now) => {
    const was = before.media?.find((one) => one.id === now.id);
    if (!was) return [];
    const parts: string[] = [];
    if (was.paused !== now.paused) parts.push(now.paused ? "stopped" : "playing");
    if (was.volume !== now.volume) parts.push(now.volume ? `volume ${now.volume}%` : "muted");
    if (was.rate !== now.rate) parts.push(`speed ${now.rate}`);
    // Playing on is no jump, and neither is a loop that starts again.
    const played = was.paused && now.paused ? 0 : ((after.clock ?? 0) - (before.clock ?? 0)) * Math.max(was.rate, now.rate);
    const moved = now.at - was.at;
    if ((moved < -1 && !now.loop) || moved > played + 2) parts.push(`${time(was.at)} → ${time(now.at)}`);
    return parts.length > 0 ? [`${now.kind} ${parts.join(", ")}`] : [];
  });
  return said.join("; ") || undefined;
}

/**
 * Compares two samples. `before` may be null (browser had no page yet), in
 * which case nothing is claimed beyond the after-state.
 */
export function diffEffect(
  action: string,
  before: PageStateSnapshot | null,
  after: PageStateSnapshot | null,
  step: number,
  ms: number,
  options?: { producedValue?: boolean },
): ActionEffect {
  if (!after) {
    return {
      step,
      ms,
      url: before?.url ?? "",
      urlChanged: false,
      docChanged: false,
      domChanged: false,
      scrolled: false,
      noop: false,
      unverified: "the page could not be sampled after this action",
    };
  }
  if (!before) {
    return {
      step,
      ms,
      url: after.url,
      urlChanged: false,
      docChanged: false,
      domChanged: false,
      scrolled: false,
      elementsAfter: after.elements,
      noop: false,
      ...(after.asked ? { asked: after.asked } : {}),
      unverified: "no before-sample (first action on this page)",
    };
  }
  const urlChanged = before.url !== after.url;
  const docChanged = before.docId !== after.docId;
  const domChanged =
    before.sig !== after.sig ||
    before.elements !== after.elements ||
    before.textLen !== after.textLen ||
    before.text !== after.text ||
    (before.target ?? "") !== (after.target ?? "");
  const scrolled = before.scrollY !== after.scrollY;
  const focusMoved = !docChanged && before.focus !== undefined && after.focus !== undefined && before.focus !== after.focus && after.focus >= 0;
  const comparable = before.canvas === after.canvas && before.pixels !== undefined && after.pixels !== undefined;
  const drawingChanged = !docChanged && comparable && before.pixels !== after.pixels;
  const media = docChanged ? undefined : mediaChange(before, after);
  const marked = !docChanged && !!after.marked && before.marked !== after.marked;
  const look = docChanged ? undefined : after.look;
  // Only a drag is meant to move what it holds; under a click the page itself may shift.
  const [right = 0, down = 0, wide = 0, high = 0] = (action === "drag" && !docChanged && after.moved) || [];
  const moved = [right || down ? `moved by ${right},${down}px` : "", wide || high ? `resized by ${wide},${high}px` : ""].filter(Boolean).join(", ");
  // Targeting an element scrolls it into view first, so on any page longer than
  // the viewport a click "scrolls the page" no matter what it does afterwards.
  // Counting that as evidence would hide every no-op on a long page — which is
  // most of them. Only the scroll action itself is judged by scroll position.
  const scrollIsEvidence = action === "scroll";
  const asked = after.asked ?? before.asked;
  const noSign =
    isMutatingAction(action) &&
    !urlChanged &&
    !docChanged &&
    !domChanged &&
    !(scrolled && scrollIsEvidence) &&
    !focusMoved &&
    !drawingChanged &&
    !media &&
    !moved &&
    !after.asked &&
    // A drag that moves nothing often selects the text on its way.
    !(marked && action !== "drag") &&
    !options?.producedValue;
  const noop = noSign && look === undefined;
  return {
    state: [after.url, after.sig, after.text, after.scrollY, after.target, comparable ? after.pixels : "", media, after.marked, look, moved && step].join("|"),
    ...(focusMoved ? { focusMoved } : {}),
    ...(noop && after.live ? { live: true } : {}),
    ...(noop && action === "press" && before.keys !== undefined && before.keys === after.keys ? { unheard: true } : {}),
    ...(drawingChanged ? { drawingChanged } : {}),
    ...(noop && after.canvas && !comparable ? { drawingUnknown: true } : {}),
    ...(media ? { media } : {}),
    ...(moved ? { moved: `the dragged element ${moved}` } : {}),
    ...(noSign && look !== undefined ? { look } : {}),
    ...(asked ? { asked } : {}),
    ...(after.unsent && !docChanged && (after.unsent.shown || noop) ? { unsent: after.unsent } : {}),
    ...(marked ? { marked: Number.parseInt(after.marked!, 10) > 0 ? "text selected" as const : "caret moved" as const } : {}),
    ...(after.fresh?.length && !docChanged ? { fresh: after.fresh } : {}),
    step,
    ms,
    url: after.url,
    urlChanged,
    docChanged,
    domChanged,
    scrolled,
    elementsBefore: before.elements,
    elementsAfter: after.elements,
    noop,
  };
}

/** One-line receipt for the model. Deliberately terse and always present. */
export function formatEffect(effect: ActionEffect, shownUrl?: string): string {
  const parts: string[] = [`step ${effect.step}`];
  if (effect.unverified) {
    parts.push(`unverified (${effect.unverified})`);
    parts.push(`${effect.ms}ms`);
    return parts.join(" · ");
  }
  if (effect.noop) {
    parts.push(
      effect.drawingUnknown
        ? "url, document and sampled DOM unchanged; the drawing could not be compared, a screenshot shows whether this worked"
        : effect.scrolled
        ? "NO OBSERVABLE EFFECT — url, document and sampled DOM unchanged (scroll changed; ignored for this action)"
        : "NO OBSERVABLE EFFECT — url, document, sampled DOM and scroll unchanged",
    );
    if (effect.live) parts.push("parts that change on their own were not compared");
    if (effect.marked) parts.push(`only ${effect.marked}`);
    parts.push(`${effect.ms}ms`);
    return parts.join(" · ");
  }
  parts.push(!effect.urlChanged ? "url unchanged" : effect.url === shownUrl ? "url changed" : `url → ${effect.url}`);
  parts.push(effect.docChanged ? "new document" : "same document");
  if (effect.elementsBefore !== undefined && effect.elementsAfter !== undefined) {
    parts.push(
      effect.domChanged
        ? `dom changed (${effect.elementsBefore}→${effect.elementsAfter} interactive)`
        : `dom unchanged (${effect.elementsAfter} interactive)`,
    );
  }
  if (effect.focusMoved) parts.push("focus moved");
  if (effect.media) parts.push(effect.media);
  if (effect.moved) parts.push(effect.moved);
  if (effect.renamed) parts.push(effect.renamed);
  if (effect.marked) parts.push(effect.marked);
  if (effect.drawingChanged) parts.push("picture changed");
  if (effect.look !== undefined) parts.push(`the look changed${effect.look ? `: ${effect.look}` : ""}`);
  if (effect.scrolled) parts.push("scrolled");
  parts.push(`${effect.ms}ms`);
  return parts.join(" · ");
}
