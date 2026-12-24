/**
 * In-page scripts for the Browser tool, executed via CDP Runtime.evaluate.
 *
 * Adapted from Bah browser (https://github.com/alexvilelabah/bah-browser),
 * MIT License, Copyright (c) Alex Vilela / VilelaLab. The observation,
 * coverage-check, verified-fill, and consent-dismissal techniques are ports
 * of Bah's page-executor.ts and overlay-script.ts, restructured for CDP:
 * observation stores matched elements in an identity registry so later actions
 * resolve refs to the exact DOM node that was observed. Ref ids are allocated
 * by the BrowserSession and are never recycled onto a different element, except
 * for the same row of a list that was built anew (pageRows.ts).
 */

import { PAGE_LOOKS_JS } from "./pageLooks.js";
import { NOTE_MEANINGS_JS, PAGE_MEANT_JS, PAGE_ROWS_JS } from "./pageRows.js";
import { PAGE_AIM_JS, PAGE_WATCH_JS } from "./pageWatch.js";

/**
 * Max interactive elements returned per observation. The dominant cost of a
 * browsing session is these lists accumulating in context (one per action), so
 * this is the primary token lever. Env-tunable; clamped to a sane range.
 */
export const MAX_OBSERVED_ELEMENTS = (() => {
  const raw = Number(process.env.TAU_BROWSER_MAX_ELEMENTS);
  return Number.isInteger(raw) && raw >= 20 && raw <= 500 ? raw : 120;
})();

export interface InteractiveElement {
  /** Stable ref for this observation. Not renumbered after pruning, so ids may have gaps. */
  id: number;
  tag: string;
  text: string;
  /** Viewport-relative center coordinates in CSS pixels (top document, frame offsets applied). */
  x: number;
  y: number;
  w: number;
  h: number;
  role?: string;
  href?: string;
  placeholder?: string;
  aria?: string;
  value?: string;
  /** Recording metadata; contents are never included here. */
  type?: string;
  name?: string;
  autocomplete?: string;
  sensitive?: boolean;
  pressed?: boolean;
  checked?: boolean;
  disabled?: boolean;
  /** aria-expanded, or whether a <summary>'s <details> is open. */
  expanded?: boolean;
  /** aria-selected, set only when true. */
  selected?: boolean;
  /** aria-current (page, step, ...), set only when present. */
  current?: string;
  required?: boolean;
  /** aria-invalid: the page marked this field as failing validation. */
  invalid?: boolean;
  /** True when the element lives inside a same-origin iframe (still clickable/fillable by ref). */
  frame?: boolean;
  /** The page marks it as something to drag, or shows a hand or move cursor on it. */
  drag?: boolean;
  /** What the icon of a control without a word is called in the page's code. A guess, never a name. */
  icon?: string;
  /** The words of its row, where a list has a control of this name in every row. */
  row?: string;
  /** The element the user pointed at with the pick action; listed first. */
  picked?: boolean;
  /** Set on a collapsed run marker: N additional similar elements were omitted after this one. */
  repeatNote?: number;
}

export interface ObservedState {
  url: string;
  title: string;
  text_sample: string;
  interactive_elements: InteractiveElement[];
  /** Label of the consent/cookie overlay that was auto-dismissed, if any. */
  dismissed?: string;
  /** Vertical scroll state, so the model knows whether scrolling can reveal more. */
  scroll?: { y: number; maxY: number; viewportH: number };
  /** Controls on the page that this list leaves out, and where they are. */
  unlisted?: { above: number; below: number; more: number };
  /** Count of cross-origin iframes whose content is invisible to observation. */
  crossFrames?: number;
  /** A box or a question that only a human should answer is on screen. */
  humanCheck?: boolean;
}

/** Result of in-page readable-content extraction (the read action). */
export interface ReadResult {
  success: boolean;
  error?: string;
  reason?: string;
  url?: string;
  title?: string;
  /** The extracted markdown-ish slice [offset, offset+maxChars). */
  content?: string;
  /** Total extracted length before slicing, for pagination. */
  total?: number;
  /**
   * False when extraction stopped at the budget, so `total` is only how much
   * was read so far and the page holds more.
   */
  complete?: boolean;
  offset?: number;
  /**
   * The text already read is gone from the page (it was rewritten between two
   * reads), so no content is returned rather than a stitched mix of versions.
   */
  stale?: boolean;
  /** The page shifted by this many characters since the last read; the place was re-found. */
  shift?: number;
}

/** Structured result returned by every in-page action helper. */
export interface PageActionResult {
  success: boolean;
  error?: string;
  /** Machine-readable failure category: 'stale_ref' | 'element_covered' | 'no_match' | 'not_editable'. */
  reason?: string;
  /** Why a ref went stale; numeric refs must never be reused across registries. */
  staleKind?: "registry_missing" | "unknown_ref" | "detached" | "rewritten";
  /** Description of the covering element when reason === 'element_covered'. */
  covering?: string;
  /** Safe next action suggested by the page runtime for a recoverable failure. */
  suggestedAction?: "dismiss" | "observe";
  info?: Record<string, unknown>;
}

/** Result of preparing a click target in-page before real input dispatch. */
export interface ClickPrepareResult extends PageActionResult {
  x?: number;
  y?: number;
  href?: string;
  label?: string;
  tag?: string;
  /** The centre was blocked, so a different point inside the target was used. */
  offCentre?: boolean;
  /** The target lets the pointer through, so what surrounds it gets the press. */
  around?: boolean;
  /** Pixels scrolled to get the target out from under fixed/sticky chrome. */
  scrolled?: number;
  /** That scroll is what made the target reachable. */
  recovered?: boolean;
  /** For a text target: how many visible controls carry that text. */
  matches?: number;
  /** For a text target: the whole name of the button or link it belongs to. */
  button?: string;
  /** modal | fixed | stacked | offscreen — what kind of thing is on top. */
  coverageKind?: "modal" | "fixed" | "stacked" | "offscreen" | "frame" | "list";
  /** False when no open layer has a close button, so that one of its own controls has to be pressed. */
  closable?: boolean;
  /** The page is still arriving, so its own code may not listen yet. */
  early?: boolean;
  /** Only an empty layer lies on top: a page at work, which usually clears it. */
  shade?: boolean;
}

/** Why an action that ran may have left the page unchanged. */
export interface StateExplanation {
  known: boolean;
  reasons?: string[];
  label?: string;
  tag?: string;
}

/**
 * Wakes lazy loaders and IntersectionObservers, so below-the-fold content that
 * mounts on visibility is present in the DOM. Once per page: menus and tips
 * close when the window scrolls or resizes, and a later look must not do that.
 */
export const NUDGE_SCRIPT = `
(function(){
  try {
    if (window.__tauNudged === document) return true;
    window.__tauNudged = document;
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    window.dispatchEvent(new Event('visibilitychange'));
    window.scrollBy(0, 1); window.scrollBy(0, -1);
    window.dispatchEvent(new Event('scroll'));
  } catch(e) {}
  return true;
})()
`;

/**
 * Conservative cookie/consent dismisser. Known CMP selectors first (high
 * confidence), then a text heuristic that only fires inside a consent-looking
 * container. Never clicks login/social/reject/settings buttons. Runs once per
 * document (guarded by a window flag). Returns the label of what it clicked,
 * or ''. A message in a frame of its own is parked for the caller, who can run
 * the same script in there.
 */
export const CONSENT_IN_FRAME = 'in a frame';
export const OVERLAY_DISMISS_SCRIPT = `
(function(){
  try {
    if (window.__tauOverlaysDismissed) return '';
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 4 && r.height > 4 && s.visibility !== 'hidden' && s.display !== 'none' && parseFloat(s.opacity || '1') > 0.05;
    };
    const fire = (el, why) => {
      try { el.scrollIntoView({ block: 'center' }); } catch(e){}
      const send = t => el.dispatchEvent(new MouseEvent(t,{bubbles:true,cancelable:true,view:window}));
      try { ['pointerdown','mousedown','pointerup','mouseup'].forEach(send); } catch(e){}
      try { if (typeof el.click === 'function') el.click(); else send('click'); } catch(e){}
      window.__tauOverlaysDismissed = true;
      return why;
    };
    const KNOWN = [
      '#onetrust-accept-btn-handler',
      '#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll',
      '#CybotCookiebotDialogBodyButtonAccept',
      '#didomi-notice-agree-button',
      '.qc-cmp2-summary-buttons button[mode="primary"]',
      '.fc-button.fc-cta-consent',
      'button.osano-cm-accept-all',
      '#truste-consent-button',
      'button[data-testid="uc-accept-all-button"]',
      '.sp_choice_type_11',
      'button.sp_choice_type_ACCEPT_ALL',
      'button[title="Accept all" i]','button[title="Accept cookies" i]',
      'button[aria-label="Accept all" i]','button[aria-label="Accept cookies" i]',
    ];
    for (const sel of KNOWN) {
      let el = null; try { el = document.querySelector(sel); } catch(e){}
      if (el && vis(el)) return fire(el, 'consent:' + sel);
    }
    const ACCEPT = /\\b(accept(?:\\s+all)?(?:\\s+cookies)?|i\\s+agree|agree|allow\\s+all|got\\s+it|aceitar(?:\\s+(?:todos|tudo))?|aceito|concordo|entendi|ok)\\b/i;
    const BAD = /\\b(delete|remove|logout|log\\s*out|cancel|unsubscribe|reject|decline|settings|manage|prefer|personaliz|customi[sz]e|with\\s+google|with\\s+facebook|with\\s+apple|with\\s+microsoft|continue\\s+with|sign\\s*in|log\\s*in|sign\\s*up|create\\s+account|excluir|apagar|remover|sair|cancelar|recusar|rejeitar|configurar|gerenciar|fazer\\s+login|criar\\s+conta)\\b/i;
    const CTX = '[id*="cookie" i],[class*="cookie" i],[id*="consent" i],[class*="consent" i],[id*="gdpr" i],[class*="gdpr" i],[id*="privacy" i],[class*="privacy" i],[id*="cmp" i],[class*="cmp" i],[aria-modal="true"],[role="dialog"]';
    const btns = Array.from(document.querySelectorAll('button, a[role="button"], [role="button"], input[type="button"], input[type="submit"], a[href="#"]'));
    for (const b of btns) {
      if (!vis(b)) continue;
      const label = (b.innerText || b.textContent || b.value || b.getAttribute('aria-label') || '').replace(/\\s+/g,' ').trim();
      if (!label || label.length > 45) continue;
      if (!ACCEPT.test(label) || BAD.test(label)) continue;
      let inCtx = false; try { inCtx = !!b.closest(CTX); } catch(e){}
      if (!inCtx) continue;
      return fire(b, 'text:' + label.slice(0,45));
    }
    for (const frame of document.querySelectorAll('iframe[id^="sp_message_iframe"],iframe[src*="privacy-mgmt.com"],iframe[title*="consent" i],iframe[title*="cookie" i],iframe[id*="consent" i],iframe[src*="consent" i]')) {
      const r = frame.getBoundingClientRect();
      if (!vis(frame) || r.width < 200 || r.height < 60 || r.bottom < 1 || r.top > innerHeight || r.right < 1 || r.left > innerWidth) continue;
      window.__tauConsentFrame = frame;
      return '${CONSENT_IN_FRAME}';
    }
    return '';
  } catch(e){ return ''; }
})()
`;

/**
 * Where the inner window of a frame is painted, and how large: its border,
 * padding, scaling and zoom move everything inside. `at` says the same about
 * the page around it, when that is a frame itself.
 */
export const FRAME_PLACE_JS = `
  function tauFramePlace(frame, at) {
    var r = frame.getBoundingClientRect(), px = function (value) { return parseFloat(value) || 0; }, style = {};
    try { style = getComputedStyle(frame) || style; } catch (e) { style = {}; }
    var scale = function (shown, own) { return !shown || !own || Math.abs(shown - own) < 1 ? 1 : shown / own; };
    var kx = scale(r.width, frame.offsetWidth), ky = scale(r.height, frame.offsetHeight);
    var x = r.left + (px(frame.clientLeft) + px(style.paddingLeft)) * kx, y = r.top + (px(frame.clientTop) + px(style.paddingTop)) * ky;
    // The page inside may count in other pixels than the space it is given.
    var wide = px(frame.clientWidth) - px(style.paddingLeft) - px(style.paddingRight), inner = 0;
    try { inner = frame.contentWindow.innerWidth; } catch (e) { inner = 0; }
    if (wide > 0 && inner > 0 && Math.abs(wide - inner) > 2) { kx *= wide / inner; ky *= wide / inner; }
    return at ? { x: at.x + x * at.kx, y: at.y + y * at.ky, kx: at.kx * kx, ky: at.ky * ky } : { x: x, y: y, kx: kx, ky: ky };
  }
`;

/**
 * How observe names an element and reads its state, kept as source text so the
 * page and the tests run the same code. A form field is named by what labels
 * it: aria-labelledby, aria-label, its <label>, then title or placeholder. What
 * is typed in a field is its value and never its name, so a checkbox no longer
 * reads as "on" and a <select> no longer reads as all of its options at once.
 */
export const ELEMENT_INFO_JS = `
${FRAME_PLACE_JS}  var TAU_INLINE_TAGS = { A: 1, ABBR: 1, B: 1, BDI: 1, BDO: 1, CITE: 1, CODE: 1, DATA: 1, DFN: 1, EM: 1, FONT: 1, I: 1, KBD: 1, LABEL: 1, MARK: 1, Q: 1, S: 1, SAMP: 1, SMALL: 1, SPAN: 1, STRONG: 1, SUB: 1, SUP: 1, TIME: 1, U: 1, VAR: 1 };
  var TAU_UNNAMED_TAGS = { INPUT: 1, SELECT: 1, TEXTAREA: 1, OPTION: 1, OPTGROUP: 1, DATALIST: 1, SCRIPT: 1, STYLE: 1, TEMPLATE: 1, NOSCRIPT: 1, SVG: 1 };
  function tauCollapse(value) {
    return String(value == null ? '' : value).replace(/\\s+/g, ' ').trim();
  }
  // Words as a person compares them, whatever kind of quote, dash, space or
  // invisible hyphen the page is written with.
  function tauPlain(value) {
    return tauCollapse(String(value == null ? '' : value).replace(/[\\u00ad\\u200b-\\u200f\\u2060\\ufeff]/g, '')).toLowerCase()
      .replace(/[\\u2018-\\u201b\\u02bc\\u00b4]/g, "'").replace(/[\\u201c-\\u201f\\u00ab\\u00bb]/g, '"').replace(/[\\u2010-\\u2015\\u2212]/g, '-');
  }
  // The words a node gives a name, leaving out a nested field's own content
  // (a <select>'s options, a <textarea>'s text) and anything aria-hidden.
  function tauNameText(node, depth) {
    if (!node || depth > 12) return '';
    if (node.nodeType === 3) return node.nodeValue || '';
    if (node.nodeType !== 1) return '';
    var tag = String(node.tagName || '').toUpperCase();
    if (TAU_UNNAMED_TAGS[tag]) return '';
    if (node.isContentEditable || (node.getAttribute && /^(textbox|searchbox)$/.test(node.getAttribute('role') || ''))) return '';
    if (depth > 0 && node.getAttribute && node.getAttribute('aria-hidden') === 'true') return '';
    var out = '';
    var kids = node.childNodes || [];
    for (var i = 0; i < kids.length; i++) out += tauNameText(kids[i], depth + 1);
    return TAU_INLINE_TAGS[tag] ? out : ' ' + out + ' ';
  }
  function tauLabelledBy(el) {
    var ids = tauCollapse(el.getAttribute && el.getAttribute('aria-labelledby'));
    if (!ids) return '';
    // Ids resolve in the element's own tree: a shadow root, or the document.
    var root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
    var doc = root && typeof root.getElementById === 'function' ? root : el.ownerDocument;
    if (!doc || typeof doc.getElementById !== 'function') return '';
    var parts = [];
    var list = ids.split(' ');
    for (var i = 0; i < list.length && i < 8; i++) {
      var ref = null;
      try { ref = doc.getElementById(list[i]); } catch (e) { ref = null; }
      if (ref) parts.push(tauNameText(ref, 0));
    }
    return tauCollapse(parts.join(' '));
  }
  var TAU_UNSEEN = /[\\u200b-\\u200f\\u202a-\\u202e\\u2060\\u2066-\\u2069\\ufeff\\u00ad\\ue000-\\uf8ff]/g;
  function tauWords(value) { return tauCollapse(String(value == null ? '' : value).replace(TAU_UNSEEN, '')); }
  function tauLetters(value) { return value.toLowerCase().normalize('NFKC').replace(/[^\\p{L}\\p{N}]+/gu, ''); }
  // What the pictures inside a control say, for one that has no words.
  function tauPictures(el) {
    if (!el.querySelectorAll) return '';
    var out = [], list = el.querySelectorAll('img[alt],[aria-label],svg title,[role=img][title]');
    for (var i = 0; i < list.length && i < 6; i++) {
      var words = tauWords((list[i].getAttribute && (list[i].getAttribute('alt') || list[i].getAttribute('aria-label') || list[i].getAttribute('title'))) || list[i].textContent);
      if (words && out.indexOf(words) < 0) out.push(words);
    }
    return out.join(' ');
  }
  // Words out of a name in the page's code: "fa-trash-o" and "DeleteIcon" say
  // trash and delete, "btn-sm" and a made-up "x7Kq" say nothing.
  var TAU_STYLE_WORD = /^(btns?|buttons?|svg|img|mui|sprites?|solid|regular|light|dark|thin|outlined?|fill|filled|line|alt|small|medium|large|size|fixed|width|spin|pulse|inverse|white|black|colou?r(ed)?|primary|secondary|tertiary|success|danger|warning|default|active|disabled|hover|focus|wrap|wrapper|container|inner|outer|content|root|base|main|inline|block|group|styles?|module|component|element|ghost|rounded|flat|only|with|has|use|css)$/;
  function tauCodeWords(value) {
    var out = [];
    String(value || '').split(/\\s+/).map(function (piece) { return piece.split('#').pop().replace(/^.*[/:]/, '').replace(/[.](svg|png|gif|webp|ico)$/i, ''); }).join(' ').replace(/([a-z])([A-Z])/g, '$1 $2').split(/[^A-Za-z]+/).forEach(function (word) {
      word = word.toLowerCase();
      if (word.length > 2 && /[aeiouy]/.test(word) && !/icon|glyph/.test(word) && !TAU_STYLE_WORD.test(word) && out.indexOf(word) < 0) out.push(word);
    });
    return out.slice(0, 4).join(' ');
  }
  // The hint a page draws itself when the mouse rests on a control.
  function tauHint(el) {
    for (var list = el.attributes || [], i = 0; i < list.length; i++) {
      var hint = tauWords(list[i].value);
      if (/^data-([a-z-]+-)?(tooltip|title|label|hint|tip)(-(text|content|title|label))?$/.test(list[i].name) && hint.length < 60 && /\\p{L}{3}|[\\u3040-\\ud7af]{2}/u.test(hint) && !/[{}<>=_]|^(true|false|top|bottom|left|right|hover)$/i.test(hint)) return hint;
    }
    return '';
  }
  // What the icon of a control without a word is called in the page's code.
  // Only a guess, so it is never taken for a name.
  function tauIconName(el) {
    if (!el.getAttribute || !el.querySelectorAll) return '';
    var parts = Array.prototype.slice.call(el.querySelectorAll('*'), 0, 12).concat([el]), found = '', i;
    for (i = 0; i < parts.length && !found; i++) {
      var part = parts[i], own = part === el, tag = String(part.tagName).toLowerCase(), get = function (key) { return part.getAttribute(key) || ''; };
      var names = String(get('class')).split(/\\s+/);
      found = tauCodeWords(get('data-icon') || get('data-glyph') || get('data-lucide') || get('data-feather'))
        || (tag === 'use' && tauCodeWords(get('href') || get('xlink:href')))
        || (tag === 'svg' && tauCodeWords(get('data-testid')))
        || (tag.indexOf('icon') >= 0 && tauCodeWords(get('name') || get('icon') || get('svgicon')))
        || (tag === 'img' && part.getBoundingClientRect().width <= 48 && tauCodeWords(get('src')))
        // Icon fonts: "fa fa-trash", "bi bi-trash", "icon-trash"; a control itself says "closeButton".
        || tauCodeWords(names.map(function (name) {
          var cut = name.indexOf('-'), font = /^(fa|la|ri|ion|bi|ti|mdi)-/.test(name) || (!own && cut > 0 && names.indexOf(name.slice(0, cut)) >= 0);
          return font ? name.slice(cut + 1) : (own ? /icon|glyph|btn|button/i : /icon|glyph/i).test(name) ? name : '';
        }).join(' '));
    }
    return found || tauCodeWords(el.getAttribute('data-testid') || el.getAttribute('data-action') || el.getAttribute('data-command')) || (/btn|button|icon/i.test(el.id) ? tauCodeWords(el.id) : '');
  }
  // The full name of a control: what a screen reader says, and what is painted
  // when the two differ. "+" with the label "Increase adults" is both.
  function tauSpoken(el) {
    var shown = tauWords(el.innerText || el.textContent || '');
    var said = tauWords((el.getAttribute && el.getAttribute('aria-label')) || tauLabelledBy(el));
    if (!said) return shown || tauPictures(el);
    var a = tauLetters(said), b = tauLetters(shown);
    if (!shown || (b && a.indexOf(b) >= 0)) return said;
    if (a && b.indexOf(a) >= 0) return shown;
    return said + ' (' + shown.slice(0, 40) + ')';
  }
  function tauLabelsText(el) {
    var labels = null;
    try { labels = el.labels; } catch (e) { labels = null; }
    if (!labels) return '';
    for (var i = 0; i < labels.length; i++) {
      var label = labels[i], text = tauCollapse(tauNameText(label, 0));
      // A star or an icon says nothing by itself, its hint does.
      if (!tauLetters(text)) text = tauWords(label.getAttribute && (label.getAttribute('aria-label') || label.getAttribute('title'))) || tauPictures(label) || text;
      if (text) return text;
    }
    return '';
  }
  function tauIsField(el) {
    var tag = String(el.tagName || '').toUpperCase();
    var role = el.getAttribute ? el.getAttribute('role') : '';
    return tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || el.isContentEditable === true || role === 'textbox' || role === 'searchbox';
  }
  // The box through which a code editor or a terminal takes its text. Nobody
  // sees it: it is tiny, faint, clipped away, or only an edit context.
  function tauHelperBox(el) {
    if (el.editContext) return true;
    if (String(el.tagName || '').toUpperCase() !== 'TEXTAREA' || !el.getBoundingClientRect) return false;
    var tiny = function (one) { var b = one.getBoundingClientRect(); return b.width < 6 || b.height < 6; };
    try {
      return tiny(el) || parseFloat(getComputedStyle(el).opacity) <= 0.05 || (!!el.parentElement && tiny(el.parentElement) && getComputedStyle(el.parentElement).overflow !== 'visible');
    } catch (e) { return false; }
  }
  // A link around a floating picture or an absolute box, or one that gives up
  // its own box, has no size: one sees the biggest thing it holds.
  function tauHeldBox(el) {
    if (!el.firstElementChild || !el.getClientRects) return null;
    var own = el.getBoundingClientRect(), best = null, most = 0;
    if (own.width >= 4 && own.height >= 4) return null;
    var style = getComputedStyle(el), held = el.querySelectorAll('*');
    if (style.display === 'none' || (style.display !== 'contents' && (style.overflow !== 'visible' || !el.getClientRects().length))) return null;
    for (var i = 0; i < held.length && i < 40; i++) {
      var r = held[i].getBoundingClientRect(), size = r.width >= 6 && r.height >= 6 ? r.width * r.height : 0;
      if (size > most) { best = held[i]; most = size; }
    }
    return best;
  }
  // A tick box or a file field is often drawn by its label, and the box of an
  // editor by the editor around it, while the real one has no size or is
  // invisible. What a person sees and presses is that.
  function tauDrawnLabel(el) {
    if (tauHelperBox(el)) {
      for (var up = el.parentElement, i = 0; up && i < 8 && up.tagName !== 'BODY'; up = up.parentElement, i++) {
        var box = up.getBoundingClientRect();
        if (box.width >= 120 && box.height >= 40) return up;
      }
      return null;
    }
    if (!el.matches) return null;
    if (!el.matches('input[type=checkbox],input[type=radio],input[type=file]')) return tauHeldBox(el);
    var shows = function (one) { var b = one.getBoundingClientRect(); return b.width >= 6 && b.height >= 6; };
    var faint = false;
    try { var style = getComputedStyle(el); faint = style.visibility === 'hidden' || parseFloat(style.opacity) <= 0.05; } catch (e) { faint = false; }
    if (shows(el) && !faint) return null;
    return Array.from(el.labels || []).find(shows) || null;
  }
  function tauFieldName(el) {
    var attr = function (name) { return el.getAttribute ? el.getAttribute(name) : null; };
    var name = tauLabelledBy(el) || tauCollapse(attr('aria-label')) || tauLabelsText(el);
    if (!name && String(el.tagName || '').toUpperCase() === 'INPUT') {
      var type = String(el.type || '').toLowerCase();
      if (type === 'button' || type === 'submit' || type === 'reset') name = tauCollapse(el.value);
      else if (type === 'image') name = tauCollapse(attr('alt'));
    }
    return name || tauCollapse(attr('title')) || tauCollapse(attr('placeholder')) || tauTextBeside(el);
  }
  // A field nobody labelled: the short text a person reads right before it, or
  // right after a tick box. Stops at another field, whose text it would be.
  function tauTextBeside(el) {
    var after = /^(checkbox|radio)$/i.test(el.type || '');
    for (var node = el, up = 0; node && up < 4; up++, node = node.parentElement) {
      if (up && /^(FORM|FIELDSET|BODY|MAIN|SECTION|ARTICLE|TABLE|TBODY|TR|LI)$/.test(node.tagName)) break;
      for (var side = after ? node.nextSibling : node.previousSibling; side; side = after ? side.nextSibling : side.previousSibling) {
        if (side.nodeType === 1 && (side.matches('input,select,textarea,button,script,style') || side.querySelector('input,select,textarea,button'))) return '';
        var text = tauCollapse(side.nodeType === 3 ? side.data : side.nodeType === 1 ? side.innerText : '');
        if (text) return text.length <= 60 ? text.replace(/[\\s:*]+$/, '') : '';
      }
    }
    return '';
  }
  // What a field shows. Nothing for password, checkable and button inputs:
  // their value is a secret, an internal token, or the label itself.
  function tauShownValue(el) {
    var tag = String(el.tagName || '').toUpperCase();
    // The text of a code editor stands beside the box it is typed into, often
    // behind the numbers of its lines.
    var editor = tauHelperBox(el) && tauDrawnLabel(el);
    if (editor) {
      var words = tauCollapse(editor.innerText).split(' '), line = 0;
      while (words.length > 1 && /^\\d+$/.test(words[0]) && (!line || Number(words[0]) === line + 1)) line = Number(words.shift());
      return words.join(' ');
    }
    if (tag === 'SELECT') {
      var option = el.selectedOptions && el.selectedOptions[0];
      return option ? (tauCollapse(option.label || option.text) || String(option.value || '')) : undefined;
    }
    if (tag === 'TEXTAREA') return typeof el.value === 'string' ? el.value : undefined;
    if (tag !== 'INPUT') return el.isContentEditable || (el.getAttribute && el.getAttribute('role') === 'textbox') ? (el.innerText || el.textContent || '') : undefined;
    var type = String(el.type || '').toLowerCase();
    if (type === 'password' || type === 'checkbox' || type === 'radio' || type === 'button' || type === 'submit' || type === 'reset' || type === 'image' || type === 'hidden') return undefined;
    return typeof el.value === 'string' ? el.value : undefined;
  }
  function tauStateOf(el) {
    var attr = function (name) { return el.getAttribute ? el.getAttribute(name) : null; };
    var state = {};
    var expanded = attr('aria-expanded');
    var parent = el.parentElement;
    if (expanded === 'true' || expanded === 'false') state.expanded = expanded === 'true';
    else if (String(el.tagName || '').toUpperCase() === 'SUMMARY' && parent && String(parent.tagName || '').toUpperCase() === 'DETAILS') state.expanded = !!parent.open;
    if (attr('aria-selected') === 'true') state.selected = true;
    var current = attr('aria-current');
    if (current && current !== 'false') state.current = String(current).slice(0, 16);
    if (el.required === true || attr('aria-required') === 'true') state.required = true;
    var invalid = attr('aria-invalid');
    if (invalid && invalid !== 'false') state.invalid = true;
    return state;
  }
  // The place of the document an element is in, seen from the top window.
  function tauPlaceOf(el) {
    var frames = [], win = el.ownerDocument && el.ownerDocument.defaultView, at = { x: 0, y: 0, kx: 1, ky: 1 };
    for (; win && win !== window && win.frameElement && frames.length < 5; win = win.parent) frames.unshift(win.frameElement);
    for (var i = 0; i < frames.length; i++) at = tauFramePlace(frames[i], at);
    return at;
  }
`;

/**
 * Observes the page: collects visible interactive elements and stores them in
 * a bidirectional identity registry. BrowserSession supplies a unique id block
 * for each observation, while surviving DOM nodes retain their existing ids.
 * Consequently a ref always means the exact node the model saw, or fails stale.
 */
export const OBSERVE_SCRIPT = `
(function() {
${ELEMENT_INFO_JS}
${PAGE_ROWS_JS}
${NOTE_MEANINGS_JS}
  const MAX = ${MAX_OBSERVED_ELEMENTS};
  const REGISTRY_VERSION = 2;
  const config = window.__tauObserveConfig || {};
  const sessionKey = String(config.sessionKey || '');
  const blockBase = Number.isSafeInteger(config.base) && config.base >= 0 ? config.base : 0;
  const basis = Number.isSafeInteger(config.basis) ? config.basis : blockBase;
  const selector = 'iframe,frame,a,button,input,textarea,select,summary,[contenteditable="true"],[role=textbox],[role=searchbox],[role=button],[role=link],[role=checkbox],[role=radio],[role=switch],[role=combobox],[role=option],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=tab],[role=treeitem],[role=slider],[role=spinbutton],[tabindex]:not([tabindex="-1"])';
  const elements = [];
  const unlisted = { above: 0, below: 0, more: 0 };
  let crossFrames = 0;
  let humanCheck = false;
  let localCursor = 0;

  const liveInTopTree = (el) => {
    if (!el || !el.isConnected || !el.ownerDocument) return false;
    let doc = el.ownerDocument;
    let guard = 0;
    try {
      while (doc && doc !== document && guard++ < 6) {
        const win = doc.defaultView;
        const frame = win && win.frameElement;
        if (!frame || !frame.isConnected || frame.contentDocument !== doc) return false;
        doc = frame.ownerDocument;
      }
    } catch (e) { return false; }
    return doc === document;
  };

  let state = window.__tauRefState;
  const validState = state
    && state.version === REGISTRY_VERSION
    && state.sessionKey === sessionKey
    && state.document === document
    && state.elementToId instanceof WeakMap
    && state.idToElement instanceof Map;
  if (!validState) {
    state = {
      version: REGISTRY_VERSION,
      sessionKey,
      document,
      elementToId: new WeakMap(),
      idToElement: new Map(),
      lastObservedIds: [],
    };
    window.__tauRefState = state;
  } else {
    // Detached nodes are retired permanently. A later re-attachment receives a
    // new id, so a ref that once failed stale can never become valid again.
    if (!state.retired) state.retired = new Map();
    for (const [id, el] of state.idToElement) {
      if (!liveInTopTree(el)) {
        state.idToElement.delete(id);
        state.elementToId.delete(el);
        // What came after the list that the running call was written for, it cannot mean.
        if (id < basis + MAX) state.retired.set(id, el);
      }
    }
    for (const id of state.retired.keys()) if (state.retired.size > MAX * 2) state.retired.delete(id);
  }

  const refFor = (el) => {
    const existing = state.elementToId.get(el);
    if (Number.isSafeInteger(existing) && state.idToElement.get(existing) === el) return existing;
    let id = blockBase + localCursor++;
    while (state.idToElement.has(id)) id = blockBase + localCursor++;
    state.elementToId.set(el, id);
    state.idToElement.set(id, el);
    return id;
  };

  const closeIconLabel = (el, rect) => {
    if (!el || String(el.tagName || '').toUpperCase() !== 'BUTTON' || rect.width > 80 || rect.height > 80) return '';
    const nodes = [el].concat(Array.from(el.querySelectorAll ? el.querySelectorAll('svg,use,i,[data-icon]') : []).slice(0, 6));
    const hint = nodes.map(node => [
      node.getAttribute && node.getAttribute('class'),
      node.getAttribute && node.getAttribute('data-icon'),
      node.getAttribute && node.getAttribute('href'),
      node.getAttribute && node.getAttribute('xlink:href'),
    ].filter(Boolean).join(' ')).join(' ').toLowerCase();
    return /(?:^|[\\s:_-])(close|dismiss|times|xmark|cross|lucide-x)(?:$|[\\s:_-])/.test(hint) ? 'Close' : '';
  };
  // A box inside a frame, in the pixels of the top window.
  const boxAt = (r, at) => ({ x: at.x + r.left * at.kx, y: at.y + r.top * at.ky, width: r.width * at.kx, height: r.height * at.ky });
  // One element as the model sees it. \`r\` is its box in the top window.
  const describe = (el, r, depth) => {
    const ariaLabel = el.getAttribute('aria-label') || '';
    const field = tauIsField(el);
    let text;
    if (field) {
      text = tauFieldName(el);
    } else {
      text = tauSpoken(el) || el.getAttribute('title') || tauHint(el) || el.getAttribute('alt') || el.getAttribute('placeholder') || el.getAttribute('name') || (el.tagName === 'IFRAME' || el.tagName === 'FRAME' ? 'Embedded frame' : el.value) || closeIconLabel(el, r) || '';
    }
    const pressed = el.getAttribute('aria-pressed');
    const checked = el.matches('input[type=checkbox],input[type=radio]') ? String(el.checked) : el.getAttribute('aria-checked');
    const shown = field ? tauShownValue(el) : undefined;
    const st = tauStateOf(el);
    return {
      id: refFor(el),
      tag: el.tagName.toLowerCase(),
      text: String(text).slice(0, 120),
      x: Math.round(r.x + r.width / 2),
      y: Math.round(r.y + r.height / 2),
      w: Math.round(r.width),
      h: Math.round(r.height),
      role: el.getAttribute('role') || undefined,
      href: (el.href && typeof el.href === 'string') ? el.href.slice(0, 300) : undefined,
      placeholder: el.getAttribute('placeholder') || undefined,
      aria: ariaLabel ? ariaLabel.slice(0, 80) : undefined,
      value: typeof shown === 'string' ? tauCollapse(shown.slice(0, 600)).slice(0, 60) : undefined,
      type: field ? String(el.type || '').toLowerCase() : undefined,
      name: field ? [el.getAttribute('name'), el.id].filter(Boolean).join(' ') || undefined : undefined,
      autocomplete: field ? el.getAttribute('autocomplete') || undefined : undefined,
      pressed: pressed === 'true' ? true : (pressed === 'false' ? false : undefined),
      checked: checked === 'true' ? true : (checked === 'false' ? false : undefined),
      disabled: (el.disabled === true || el.getAttribute('aria-disabled') === 'true') ? true : undefined,
      icon: text || field ? undefined : tauIconName(el).slice(0, 60) || undefined,
      expanded: st.expanded,
      selected: st.selected,
      current: st.current,
      required: st.required,
      invalid: st.invalid,
      drag: el.getAttribute('draggable') === 'true' ? true : undefined,
      frame: depth > 0 ? true : undefined,
    };
  };
  // Elements that carry no role, but can be pressed or dragged: the outermost
  // one with such a cursor (a card or a row built from divs), or one with an
  // inline onclick or marked draggable. A <label> is left out, since the field
  // it names is listed already.
  const CLICKABLE_MAX = 30;
  const NOT_CLICKABLE = { LABEL: 1, HTML: 1, BODY: 1, OPTION: 1, OPTGROUP: 1 };
  const cursors = new Map();
  const cursorOf = (el, win) => {
    if (cursors.has(el)) return cursors.get(el);
    let value = '';
    try { value = String(win.getComputedStyle(el).cursor || ''); } catch (e) { value = ''; }
    cursors.set(el, value);
    return value;
  };
  // Across a shadow boundary, the top of a shadow tree belongs to its host.
  const composedParent = (el) => el.parentElement || (el.parentNode && el.parentNode.nodeType === 11 ? el.parentNode.host : null);
  const composedContains = (outer, inner) => {
    let node = inner;
    let guard = 0;
    while (node && guard++ < 500) {
      if (node === outer) return true;
      node = node.parentNode || (node.nodeType === 11 ? node.host : null);
    }
    return false;
  };
  const pointerRoot = (el, win) => {
    if (el.hasAttribute && (el.hasAttribute('onclick') || el.getAttribute('draggable') === 'true')) return true;
    const cursor = cursorOf(el, win);
    if (cursor !== 'pointer' && cursor !== 'grab' && cursor !== 'move') return false;
    const parent = composedParent(el);
    return !parent || cursorOf(parent, win) !== cursor;
  };
  const clickableEls = new Map();
  let clickables = 0;
  // Walks a document or an open shadow root in document order. A shadow root
  // is walked right after its host, so its controls are listed where they
  // show. Frames are gathered for the caller to walk afterwards.
  const walk = (scope, at, depth, win, frames) => {
    let all, controls;
    try {
      all = scope.querySelectorAll('*');
      controls = new Set(scope.querySelectorAll(selector));
    } catch (e) { return; }
    const inside = [];
    for (const el of all) {
      if (elements.length >= MAX) {
        // Only counted, never described: this says how much is left.
        if (controls.has(el)) { const r = boxAt(el.getBoundingClientRect(), at); if (r.width > 0 && r.height > 0) { if (r.y + r.height < 0) unlisted.above++; else if (r.y > innerHeight * 2) unlisted.below++; else unlisted.more++; } }
        continue;
      }
      while (inside.length) {
        const top = inside[inside.length - 1];
        if (typeof top.contains === 'function' && top.contains(el)) break;
        inside.pop();
      }
      const tag = String(el.tagName || '').toUpperCase();
      const checks = tag === 'IFRAME' && /captcha|arkoselabs|challenges[.]cloudflare/i.test(el.src);
      // The badge of a check that runs unseen: there is nothing to do in it.
      if (checks && /[?&]size=invisible/.test(el.src)) continue;
      if (tag === 'IFRAME' || tag === 'FRAME') frames.push(el);
      const control = controls.has(el);
      if (control || (clickables < CLICKABLE_MAX && inside.length === 0 && !NOT_CLICKABLE[tag])) {
        const drawn = control ? tauDrawnLabel(el) : null;
        const r = boxAt((drawn || el).getBoundingClientRect(), at);
        const inView = r.width > 0 && r.height > 0 && !(r.y + r.height < 0 || r.x + r.width < 0 || r.y > innerHeight * 2 || r.x > innerWidth);
        if (control && !inView && r.width > 0 && r.height > 0) { if (r.y + r.height < 0) unlisted.above++; else if (r.y > innerHeight * 2) unlisted.below++; }
        let style = null;
        if (inView) { try { style = win.getComputedStyle(drawn || el); } catch (e) { style = null; } }
        if (style && style.visibility !== 'hidden' && style.display !== 'none') {
          if (checks) humanCheck = true;
          if (control) {
            const entry = describe(el, r, depth);
            // A picture link without a word, which the page itself hides as a
            // copy of another one, or a field nobody can write in or reach with
            // Tab: they would only take a real control's place.
            if (el.getAttribute('aria-hidden') !== 'true' || !(tag === 'A' ? !entry.text : el.readOnly && el.tabIndex < 0)) elements.push(entry);
          } else if (r.width >= 8 && r.height >= 8 && r.width * r.height <= innerWidth * innerHeight * 0.6 && pointerRoot(el, win)) {
            const entry = describe(el, r, depth);
            if (entry.text || entry.icon) {
              if (cursorOf(el, win) !== 'pointer' && !el.hasAttribute('onclick')) entry.drag = true;
              elements.push(entry);
              clickableEls.set(entry.id, el);
              clickables++;
            }
          }
        }
      }
      if (control) inside.push(el);
      if (el.shadowRoot) {
        if (window.__tauWatch) window.__tauWatch.join(el.shadowRoot);
        walk(el.shadowRoot, at, depth, win, frames);
      }
    }
  };
  // Walks a document plus its same-origin iframes (payment forms, embedded
  // editors, docs viewers). Frame elements get their coordinates translated to
  // top-viewport space, so real-input clicks land in the right frame for free.
  const collect = (doc, at, depth) => {
    const win = doc.defaultView;
    if (!win) return;
    const frames = [];
    walk(doc, at, depth, win, frames);
    if (depth >= 3) return;
    for (const f of frames) {
      if (elements.length >= MAX) return;
      const fr = f.getBoundingClientRect();
      if (fr.width < 30 || fr.height < 30) continue;
      const box = boxAt(fr, at);
      if (box.y + box.height < 0 || box.x + box.width < 0 || box.y > innerHeight * 2 || box.x > innerWidth) continue;
      let cd = null;
      try { cd = f.contentDocument; } catch (e) { cd = null; }
      if (cd && window.__tauWatch) window.__tauWatch.join(cd);
      if (!cd || !cd.body) { crossFrames++; continue; }
      collect(cd, tauFramePlace(f, at), depth + 1);
    }
  };
  collect(document, { x: 0, y: 0, kx: 1, ky: 1 }, 0);
  // The page's words, without what closed drop-down lists hold.
  const seenText = () => {
    let words = document.body?.innerText || '';
    for (const list of Array.from(document.querySelectorAll('select')).slice(0, 20)) words = words.replace(list.innerText, ' ');
    return words;
  };
  // A clickable that only wraps one control with the same words adds nothing,
  // and one holding more than three controls is a container, not a control.
  if (clickableEls.size) {
    const controlEntries = elements.filter(entry => !clickableEls.has(entry.id));
    for (let i = elements.length - 1; i >= 0; i--) {
      const holder = clickableEls.get(elements[i].id);
      if (!holder) continue;
      const held = controlEntries.filter(entry => composedContains(holder, state.idToElement.get(entry.id)));
      if (held.length > 3 || (held.length === 1 && held[0].text === elements[i].text)) elements.splice(i, 1);
    }
  }
  // Equal names in a list ("Select", "Select") do not say which is which. A person
  // sees the row, so the first control of each row is told with the row's words,
  // unless another control there names the row already.
  const nameOf = (entry) => [entry.tag, entry.type, entry.text || entry.icon || entry.href].join('|');
  const nodeOf = (entry) => state.idToElement.get(entry.id);
  const equals = new Map(), kinds = new Map();
  for (const entry of elements) equals.set(nameOf(entry), (equals.get(nameOf(entry)) || []).concat(entry));
  const rows = new Set(), places = new Map(), held = new Map(), placed = new Set();
  const findRows = (group, quiet) => {
    if (group.length < 2) return;
    // How many of them each element around them holds.
    const holds = new Map(), lists = new Map(), same = new Map();
    for (const entry of group) for (let up = nodeOf(entry); up; up = composedParent(up)) holds.set(up, (holds.get(up) || 0) + 1);
    for (const entry of group) {
      let row = nodeOf(entry), list = composedParent(row);
      while (list && holds.get(list) === 1) { row = list; list = composedParent(list); }
      if (!list || row === nodeOf(entry)) continue;
      if (!lists.has(list)) lists.set(list, tauKids(list));
      const beside = lists.get(list), seen = quiet || rows.has(row);
      if (!quiet) rows.add(row);
      if (!beside.some(other => other !== row && other.tagName === row.tagName && holds.has(other))) continue;
      same.set(row, beside.indexOf(row));
      if (!held.has(row)) held.set(row, elements.filter(other => composedContains(row, nodeOf(other))));
      const place = { row: row, list: list, group: same }, inside = held.get(row);
      if (!placed.has(entry)) places.set(entry, place);
      placed.add(entry);
      for (const other of inside) if (!places.has(other)) places.set(other, place);
      if (seen) continue;
      if (inside.some(other => other.text && equals.get(nameOf(other)).length === 1)) continue;
      let words = tauCollapse(row.innerText || '');
      if (words.length > 600) continue;
      for (const other of inside) if (other.text) words = words.replace(other.text, ' ');
      words = tauCollapse(words.replace(/[[(]\\s*[)\\]]/g, ' '));
      if (words) entry.row = words.length > 70 ? words.slice(0, 44) + String.fromCharCode(0x2026) + words.slice(-25) : words;
    }
  };
  // "Like 5" and "Like 6" stand in rows as well, but their names tell them apart.
  for (const entry of elements) { const kind = nameOf(entry).replace(/[0-9]+/g, '0'); kinds.set(kind, (kinds.get(kind) || []).concat(entry)); }
  for (const group of kinds.values()) findRows(group, true);
  for (const group of equals.values()) findRows(group);
  // The element the user pointed at with pick leads the list and gets a ref
  // even when it is not a control: they meant exactly that element.
  const pickedEl = window.__tauPickTarget;
  if (pickedEl) {
    try { delete window.__tauPickTarget; } catch (e) { window.__tauPickTarget = undefined; }
    if (liveInTopTree(pickedEl)) {
      const known = state.elementToId.get(pickedEl);
      const at = known === undefined ? -1 : elements.findIndex(item => item.id === known);
      let entry = at >= 0 ? elements.splice(at, 1)[0] : null;
      if (!entry) entry = describe(pickedEl, boxAt(pickedEl.getBoundingClientRect(), tauPlaceOf(pickedEl)), pickedEl.ownerDocument === document ? 0 : 1);
      entry.picked = true;
      elements.unshift(entry);
    }
  }
  state.lastObservedIds = elements.map(el => el.id);
  try { noteMeanings(elements, places, nodeOf, state, blockBase, basis); } catch (e) {}
  // Do not leave the legacy positional array around: resolving through it can
  // silently bind an old numeric ref to a different element after a rerender.
  try { delete window.__tauRefs; } catch (e) { window.__tauRefs = undefined; }
  const doc = document.documentElement;
  return {
    url: location.href,
    title: document.title,
    text_sample: seenText().replace(/\\s+/g, ' ').slice(0, 600),
    interactive_elements: elements,
    scroll: {
      y: Math.round(window.scrollY),
      maxY: Math.max(0, Math.round((doc?.scrollHeight || 0) - innerHeight)),
      viewportH: Math.round(innerHeight),
    },
    unlisted: unlisted.above || unlisted.below || unlisted.more ? unlisted : undefined,
    crossFrames: crossFrames || undefined,
    humanCheck: humanCheck || undefined,
  };
})()
`;

/**
 * Where one page of read output ends, and where a continued read picks up.
 * Methods of the page-tools object, kept as source text so the tests run the
 * same code the page does.
 */
export const READ_HELPERS_JS = `
  // The last paragraph break, sentence end, line break or space inside the
  // budget (each only past a floor, so a page never comes back nearly empty),
  // else exactly at the budget.
  readCut(text, start, budget) {
    if (text.length - start <= budget) return text.length;
    const win = text.slice(start, start + budget);
    const para = win.lastIndexOf('\\n\\n');
    if (para >= budget * 0.5) {
      let end = para;
      while (end < win.length && win[end] === '\\n') end++;
      return start + end;
    }
    const sentence = this.sentenceEnd(win, Math.floor(budget * 0.25));
    if (sentence > 0) return start + sentence;
    const line = win.lastIndexOf('\\n');
    if (line >= budget * 0.25) return start + line + 1;
    const space = win.lastIndexOf(' ');
    if (space > 0) return start + space + 1;
    return start + budget;
  },
  // End of the last sentence that finishes at or after floor: a terminator
  // (closing quotes and brackets allowed) followed by whitespace, or a CJK
  // full stop, which needs no space after it.
  sentenceEnd(win, floor) {
    const ends = '.!?' + String.fromCharCode(0x2026);
    const cjkEnds = String.fromCharCode(0x3002, 0xff01, 0xff1f);
    const closers = '"\\')]' + String.fromCharCode(0x2019, 0x201d, 0x300d, 0x300f, 0xff09);
    for (let i = win.length - 1; i >= floor; i--) {
      const ch = win[i];
      if (ch === ' ' || ch === '\\n') {
        let j = i - 1;
        while (j >= 0 && closers.indexOf(win[j]) !== -1) j--;
        if (j >= 0 && (ends.indexOf(win[j]) !== -1 || cjkEnds.indexOf(win[j]) !== -1)) {
          let end = i;
          while (end < win.length && (win[end] === ' ' || win[end] === '\\n')) end++;
          return end;
        }
      } else if (cjkEnds.indexOf(ch) !== -1) {
        let end = i + 1;
        while (end < win.length && closers.indexOf(win[end]) !== -1) end++;
        return end;
      }
    }
    return 0;
  },
  // Where the text already read now ends: the copy of anchor closest to the
  // old offset, within radius. -1 when the page no longer contains it.
  findAnchor(text, offset, anchor, radius) {
    if (!anchor) return -1;
    const lo = Math.max(0, offset - radius - anchor.length);
    const hi = Math.min(text.length, offset + radius);
    const region = text.slice(lo, hi);
    let best = -1;
    let bestDistance = Infinity;
    let at = region.indexOf(anchor);
    while (at !== -1) {
      const end = lo + at + anchor.length;
      const distance = Math.abs(end - offset);
      if (distance < bestDistance) {
        best = end;
        bestDistance = distance;
      }
      at = region.indexOf(anchor, at + 1);
    }
    return best;
  },
`;

/**
 * Idempotent in-page action helpers. Injected before each action call.
 * Click targets are *prepared* here (resolve, scroll into view, coverage
 * check) and then clicked with real CDP input from the Node side;
 * `fallbackClick` is the synthetic-event fallback when real input fails.
 */
export const PAGE_TOOLS_SCRIPT = `
${ELEMENT_INFO_JS}
${PAGE_ROWS_JS}
${PAGE_WATCH_JS}
window.__tauPageState = window.__tauPageState || {};
window.__tauPageTools = Object.assign(window.__tauPageTools || {}, {
  version: 2,
${PAGE_AIM_JS}
${PAGE_LOOKS_JS}
  visible(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const r = el.getBoundingClientRect();
    const view = el.ownerDocument && el.ownerDocument.defaultView;
    const s = (view && view.getComputedStyle ? view.getComputedStyle(el) : getComputedStyle(el));
    if (!(r.width > 0 && r.height > 0)) return false;
    if (s.visibility === 'hidden' || s.display === 'none') return false;
    if (s.pointerEvents === 'none') return false;
    const opacity = parseFloat(s.opacity);
    if (!Number.isNaN(opacity) && opacity <= 0.01) return false;
    return true;
  },
  closeIconHint(el) {
    if (!el) return false;
    const nodes = [el].concat(Array.from(el.querySelectorAll ? el.querySelectorAll('svg,use,i,[data-icon]') : []).slice(0, 6));
    const hint = nodes.map(node => [
      node.getAttribute && node.getAttribute('class'),
      node.getAttribute && node.getAttribute('data-icon'),
      node.getAttribute && node.getAttribute('href'),
      node.getAttribute && node.getAttribute('xlink:href'),
    ].filter(Boolean).join(' ')).join(' ').toLowerCase();
    return /(?:^|[\\s:_-])(close|dismiss|times|xmark|cross|lucide-x)(?:$|[\\s:_-])/.test(hint);
  },
  label(el) {
    if (tauIsField(el)) return tauFieldName(el);
    const named = el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') ? tauSpoken(el) : '';
    const explicit = (named || el.innerText || el.textContent || el.getAttribute('title') || tauHint(el) || el.getAttribute('placeholder') || el.value || '').replace(/\\s+/g, ' ').trim();
    if (explicit) return explicit;
    if (String(el.tagName || '').toUpperCase() === 'BUTTON' && this.closeIconHint(el)) return 'Close';
    return '';
  },
  // Bounding rect translated to top-viewport coordinates: for elements inside
  // same-origin iframes, walks the frameElement chain adding each frame's
  // offset, so CDP real-input events (which are top-viewport coords) land right.
  absRect(el) {
    const r = el.getBoundingClientRect(), at = tauPlaceOf(el);
    return { left: at.x + r.left * at.kx, top: at.y + r.top * at.ky, width: r.width * at.kx, height: r.height * at.ky };
  },
  describeEl(hit) {
    const classText = hit && typeof hit.className === 'string'
      ? hit.className.trim().split(/\\s+/).filter(Boolean).slice(0, 3).join('.')
      : '';
    const label = hit ? this.label(hit).slice(0, 50) : '';
    return (hit.tagName || '?').toLowerCase()
      + (hit.id ? '#' + hit.id : '')
      + (classText ? '.' + classText : '')
      + (label ? ' ["' + label + '"]' : '');
  },
  liveInTopTree(el) {
    if (!el || !el.isConnected || !el.ownerDocument) return false;
    let doc = el.ownerDocument;
    let guard = 0;
    try {
      while (doc && doc !== document && guard++ < 6) {
        const win = doc.defaultView;
        const frame = win && win.frameElement;
        if (!frame || !frame.isConnected || frame.contentDocument !== doc) return false;
        doc = frame.ownerDocument;
      }
    } catch (e) { return false; }
    return doc === document;
  },
  semanticOverlay(el) {
    if (!el || !el.matches) return false;
    const selector = '[role="dialog"],[aria-modal="true"],[popover]:popover-open,[class*="modal" i],[class*="popup" i],[class*="dialog" i],[class*="lightbox" i],[class*="drawer" i],[class*="overlay" i],[id*="modal" i],[id*="popup" i]';
    try { return el.matches(selector); } catch (e) { return false; }
  },
  geometryOverlay(el, allowSidePanel) {
    if (!this.visible(el)) return false;
    const r = el.getBoundingClientRect();
    const view = (el.ownerDocument && el.ownerDocument.defaultView) || window;
    const vw = Math.max(1, Number(view.innerWidth || innerWidth));
    const vh = Math.max(1, Number(view.innerHeight || innerHeight));
    const s = view.getComputedStyle ? view.getComputedStyle(el) : getComputedStyle(el);
    const positioned = s.position === 'fixed' || s.position === 'absolute';
    if (!positioned) return false;
    const fullLayer = r.width >= vw * 0.72 && r.height >= vh * 0.72;
    const nearLeft = r.left <= 8;
    const nearRight = r.right >= vw - 8;
    const sidePanel = r.height >= vh * 0.7 && r.width >= Math.min(220, vw * 0.22) && (nearLeft || nearRight);
    const z = parseInt(s.zIndex || '0', 10) || 0;
    const background = String(s.backgroundColor || '').toLowerCase();
    const transparent = background === '' || background === 'transparent'
      || /rgba?\\([^)]*,\\s*0(?:\\.0+)?\\s*\\)$/.test(background);
    return (fullLayer && (s.position === 'fixed' || z > 0 || !transparent))
      || (!!allowSidePanel && sidePanel && (s.position === 'fixed' || z > 0));
  },
  findOverlayScope(hit) {
    let node = hit;
    let geometric = null;
    let guard = 0;
    while (node && guard++ < 14) {
      if (this.semanticOverlay(node) && this.visible(node)) return node;
      if (this.geometryOverlay(node, true)) geometric = node;
      const doc = node.ownerDocument;
      if (node === (doc && doc.body) || node === (doc && doc.documentElement)) break;
      node = node.parentElement;
    }
    return geometric;
  },
  rememberBlocker(hit, x, y) {
    const scope = this.findOverlayScope(hit);
    window.__tauPageState.lastBlocker = { hit, scope, x, y, at: Date.now() };
    return scope;
  },
  // Containment across shadow boundaries: a shadow root belongs to its host.
  composedContains(outer, inner) {
    let node = inner;
    let guard = 0;
    while (node && guard++ < 500) {
      if (node === outer) return true;
      node = node.parentNode || (node.nodeType === 11 ? node.host : null);
    }
    return false;
  },
  // A hit counts as on-target when it IS the element or sits inside it.
  hitsItself(el, hit) {
    return !!hit && (hit === el || el.contains(hit) || this.composedContains(el, hit));
  },
  // What wraps the element answers for one that lets the pointer through. But
  // beside a box that cuts the element off, it is just the page around it.
  // Anything else is a different element painted on top.
  pointHitsTarget(el, hit, x, y) {
    if (!hit) return false;
    if (this.hitsItself(el, hit)) return true;
    if (!hit.contains(el) && !this.composedContains(hit, el)) return false;
    for (let box = el.parentElement; box && box !== hit; box = box.parentElement) {
      const r = box.getBoundingClientRect();
      if ((x < r.left || x > r.right || y < r.top || y > r.bottom) && getComputedStyle(box).overflow !== 'visible') return false;
    }
    return true;
  },
  // Hit-test in the element's own tree. Inside a shadow root, the root answers
  // with the element under the point where the document would name the host.
  hitScope(el) {
    const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
    return root && root !== el && typeof root.elementFromPoint === 'function'
      ? root
      : (el.ownerDocument || document);
  },
  // The focused element, followed into open shadow roots and same-origin frames.
  deepActive() {
    let el = document.activeElement;
    let guard = 0;
    while (el && guard++ < 10) {
      if (el.shadowRoot && el.shadowRoot.activeElement) { el = el.shadowRoot.activeElement; continue; }
      const tag = String(el.tagName || '').toUpperCase();
      if (tag === 'IFRAME' || tag === 'FRAME') {
        let inner = null;
        try { inner = el.contentDocument; } catch (e) { inner = null; }
        // Some editors are a whole page of their own: there the body is the text box.
        if (inner && inner.activeElement && (inner.activeElement !== inner.body || inner.body.isContentEditable)) { el = inner.activeElement; continue; }
      }
      break;
    }
    return el;
  },
  // Matches in the document and in every open shadow root inside it, the
  // document's own first.
  deepAll(selector, page = document) {
    const out = [];
    const visit = (scope, depth) => {
      let list = [];
      try { list = scope.querySelectorAll(selector); } catch (e) { return; }
      for (const el of list) out.push(el);
      if (depth >= 8) return;
      let all = [];
      try { all = scope.querySelectorAll('*'); } catch (e) { return; }
      for (const el of all) if (el.shadowRoot) visit(el.shadowRoot, depth + 1);
    };
    visit(page, 0);
    return out;
  },
  // Rendered text inside open shadow roots, which body.innerText leaves out.
  shadowText() {
    let out = '';
    const visit = (scope, depth) => {
      let all = [];
      try { all = scope.querySelectorAll('*'); } catch (e) { return; }
      for (const el of all) {
        const root = el.shadowRoot;
        if (!root) continue;
        for (const child of Array.from(root.children || [])) {
          const tag = String(child.tagName || '').toUpperCase();
          if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'TEMPLATE') continue;
          out += ' ' + (child.innerText || child.textContent || '');
        }
        if (depth < 8) visit(root, depth + 1);
      }
    };
    visit(document, 0);
    return out;
  },
  // Points to try inside an element, best first. Testing only the centre fails
  // whenever a badge, ribbon, sticker or price label is stacked over the middle
  // of a control — common, and no reason to abandon the click when the rest of
  // the control is reachable.
  hitPoints(el, fine) {
    const doc = el.ownerDocument || document;
    const view = doc.defaultView || window;
    const r = el.getBoundingClientRect();
    // Sample inside the element's VISIBLE part. An element taller than the
    // viewport, or one hanging half off the fold, has a perfectly clickable
    // area even though its geometric centre is nowhere on screen.
    const left = Math.max(r.left, 1);
    const right = Math.min(r.right, view.innerWidth - 1);
    const top = Math.max(r.top, 1);
    const bottom = Math.min(r.bottom, view.innerHeight - 1);
    if (right <= left || bottom <= top) return [];
    const fx = [0.5, 0.22, 0.78, 0.5, 0.5, 0.22, 0.78, 0.22, 0.78];
    const fy = [0.5, 0.5, 0.5, 0.22, 0.78, 0.22, 0.22, 0.78, 0.78];
    const out = [];
    if (fine) {
      for (let i = 0; i < 100; i++) out.push({ x: left + (right - left) * (i % 10 + 0.5) / 10, y: top + (bottom - top) * (Math.floor(i / 10) + 0.5) / 10, centre: true });
      return out;
    }
    // A link that runs over several lines is made of pieces, and the middle of
    // its box is often other text: aim at the pieces, the longest first.
    const pieces = el.getClientRects ? Array.from(el.getClientRects()).filter(p => p.width > 3 && p.height > 3) : [];
    if (pieces.length > 1) {
      for (const p of pieces.sort((a, b) => b.width * b.height - a.width * a.height).slice(0, 4)) {
        const x = (Math.max(p.left, left) + Math.min(p.right, right)) / 2, y = (p.top + p.bottom) / 2;
        if (x > left && x < right && y > top && y < bottom) out.push({ x: x, y: y, centre: true });
      }
    }
    for (let i = 0; i < fx.length; i++) {
      out.push({
        x: left + (right - left) * fx[i],
        y: top + (bottom - top) * fy[i],
        centre: i === 0,
      });
    }
    return out;
  },
  clickablePoint(el) {
    const scope = this.hitScope(el);
    const points = this.hitPoints(el);
    let blocker = null, around = null;
    for (const at of points) {
      const hit = scope.elementFromPoint(at.x, at.y);
      if (this.hitsItself(el, hit)) return { found: true, x: at.x, y: at.y, centre: at.centre || !!around, tried: points.length };
      if (this.pointHitsTarget(el, hit, at.x, at.y)) around = around || at;
      else if (!blocker && hit) blocker = hit;
    }
    if (around && getComputedStyle(el).pointerEvents !== 'none') {
      // A ring, a thin line or a corner shape is nowhere near its own middle.
      const own = this.hitPoints(el, true).filter(at => this.hitsItself(el, scope.elementFromPoint(at.x, at.y)));
      if (own.length) return Object.assign({ found: true, tried: points.length }, own[own.length >> 1]);
    }
    if (around) return { found: true, x: around.x, y: around.y, centre: around.centre, tried: points.length };
    return { found: false, blocker: blocker, tried: points.length };
  },
  // Why is something on top: a dialog you must close, page chrome that does not
  // scroll, or a plain element painted above — three different situations that
  // deserve three different answers.
  classifyBlocker(blocker) {
    if (!blocker) return { kind: 'offscreen' };
    // An overlay scope is either semantic (role=dialog, drawer/modal naming) or
    // geometric (a full-viewport layer or a side panel). Both are things a user
    // closes, so both are dismissible — and this test has to come FIRST: a
    // modal backdrop is position:fixed too, and calling it page furniture would
    // send the caller scrolling instead of closing it.
    const scope = this.findOverlayScope(blocker);
    if (scope) return { kind: 'modal', node: scope };
    let node = blocker;
    let guard = 0;
    while (node && guard++ < 8) {
      let s;
      try { s = getComputedStyle(node); } catch (e) { break; }
      // Fixed or sticky, but not an overlay: headers, language bars, cookie
      // strips. Nothing to dismiss; they move only when the page scrolls.
      if (s.position === 'fixed' || s.position === 'sticky') return { kind: 'fixed', node: node };
      node = node.parentElement;
    }
    return { kind: 'stacked', node: blocker };
  },
  // Full-width bands of fixed/sticky chrome pinned to the top or bottom of the
  // viewport. Found by computed position and geometry — never by name.
  fixedBands(el) {
    const doc = el.ownerDocument || document;
    const view = doc.defaultView || window;
    const vh = Math.max(1, view.innerHeight);
    const vw = Math.max(1, view.innerWidth);
    const band = { top: 0, bottom: vh };
    let nodes = [];
    try { nodes = doc.querySelectorAll('body *'); } catch (e) { return band; }
    const cap = nodes.length < 2500 ? nodes.length : 2500;
    for (let i = 0; i < cap; i++) {
      const node = nodes[i];
      if (node === el || node.contains(el) || el.contains(node)) continue;
      let s;
      try { s = getComputedStyle(node); } catch (e) { continue; }
      if (s.position !== 'fixed' && s.position !== 'sticky') continue;
      if (!this.visible(node)) continue;
      const r = node.getBoundingClientRect();
      if (r.width < vw * 0.5 || r.height <= 0 || r.height > vh * 0.5) continue;
      if (r.top <= 2 && r.bottom > band.top) band.top = r.bottom;
      else if (r.bottom >= vh - 2 && r.top < band.bottom) band.bottom = r.top;
    }
    return band;
  },
  // scrollIntoView({block:'center'}) cannot centre anything on a page too short
  // to scroll, so a target near the top stays under a sticky header. Move it
  // into the free band between the fixed layers instead.
  clearFixedCoverage(el) {
    const doc = el.ownerDocument || document;
    const view = doc.defaultView || window;
    const band = this.fixedBands(el);
    const free = band.bottom - band.top;
    if (free < 40) return { scrolled: 0, band: band };
    const r = el.getBoundingClientRect();
    const desiredTop = band.top + Math.max(6, (free - r.height) / 2);
    const delta = Math.round(r.top - desiredTop);
    if (Math.abs(delta) < 4) return { scrolled: 0, band: band };
    if (typeof view.scrollBy !== 'function') return { scrolled: 0, band: band };
    const before = view.scrollY || 0;
    try { view.scrollBy(0, delta); } catch (e) { return { scrolled: 0, band: band }; }
    return { scrolled: Math.round((view.scrollY || 0) - before), band: band };
  },
  // Does a point on the element actually reach the element? Tries several
  // points, then tries to get out from under fixed chrome, and only then
  // reports a blocker — classified, so the caller knows whether to dismiss
  // something, scroll, or treat it as a defect in the page.
  // Checked inside the element's own document AND at every hosting-frame level,
  // so a top-page modal covering an iframe form is caught too.
  coverageCheck(el) {
    const doc = el.ownerDocument || document;
    const dwin = doc.defaultView || window;
    let attempt = this.clickablePoint(el);
    let scrolled = 0;
    let recovered = false;
    if (!attempt.found) {
      const first = this.classifyBlocker(attempt.blocker);
      if (first.kind === 'fixed' || first.kind === 'offscreen') {
        const moved = this.clearFixedCoverage(el);
        scrolled = moved.scrolled || 0;
        if (scrolled !== 0) {
          const retry = this.clickablePoint(el);
          if (retry.found) {
            attempt = retry;
            recovered = true;
          }
        }
      }
    }
    if (!attempt.found) {
      const verdict = this.classifyBlocker(attempt.blocker);
      const scope = verdict.node || attempt.blocker;
      const r = el.getBoundingClientRect();
      if (attempt.blocker) {
        this.rememberBlocker(attempt.blocker, r.left + r.width / 2, r.top + r.height / 2);
      }
      let z = 0;
      try { z = parseInt(getComputedStyle(scope || el).zIndex, 10) || 0; } catch (e) { z = 0; }
      let openOverlays = 0, closable;
      try {
        const open = this.overlayCandidates();
        openOverlays = open.length;
        closable = this.closable(open);
      } catch (e) {}
      const framed = this.fillsWithFrame(scope);
      return {
        ok: false,
        covering: this.describeEl(scope || el),
        shade: this.isShade(attempt.blocker),
        dismissible: verdict.kind === 'modal' && !framed,
        kind: framed ? 'frame' : verdict.kind,
        sampled: attempt.tried,
        scrolled: scrolled,
        zIndex: z,
        openOverlays: openOverlays,
        closable: closable,
      };
    }
    const answer = this.hitScope(el).elementFromPoint(attempt.x, attempt.y);
    const viaWrapper = !!answer && !this.hitsItself(el, answer);
    let x = Math.min(Math.max(attempt.x, 0.25), dwin.innerWidth - 0.25);
    let y = Math.min(Math.max(attempt.y, 0.25), dwin.innerHeight - 0.25);
    const localPoint = { x: x, y: y };
    let win = dwin, guard = 0;
    while (win && win !== window && win.frameElement && guard++ < 5) {
      const fe = win.frameElement, place = tauFramePlace(fe);
      x = place.x + x * place.kx; y = place.y + y * place.ky;
      const pwin = fe.ownerDocument.defaultView;
      // Asked in the tree the frame is in: from outside, a web component
      // answers for everything it holds.
      const phit = this.hitScope(fe).elementFromPoint(
        Math.min(Math.max(x, 1), pwin.innerWidth - 1),
        Math.min(Math.max(y, 1), pwin.innerHeight - 1),
      );
      if (phit && phit !== fe && !this.composedContains(fe, phit) && !this.composedContains(phit, fe)) {
        const scope = this.rememberBlocker(phit, x, y);
        const verdict = this.classifyBlocker(phit);
        return {
          ok: false,
          covering: this.describeEl(scope || phit),
          dismissible: verdict.kind === 'modal',
          kind: verdict.kind,
          sampled: 1,
          scrolled: scrolled,
          zIndex: 0,
          openOverlays: 0,
        };
      }
      win = win.parent;
    }
    return {
      ok: true,
      viaWrapper: viaWrapper,
      x: localPoint.x,
      y: localPoint.y,
      offCentre: !attempt.centre,
      scrolled: scrolled,
      recovered: recovered,
    };
  },
  // A layer whose content is a frame has nothing to close from out here.
  fillsWithFrame(layer) {
    if (!layer || !layer.matches) return false;
    const frames = layer.matches('iframe,frame') ? [layer] : Array.from(layer.querySelectorAll('iframe,frame')).slice(0, 20);
    return frames.some(frame => {
      if (!this.visible(frame)) return false;
      const r = frame.getBoundingClientRect(), side = (from, to, size) => Math.max(0, Math.min(to, size) - Math.max(from, 0));
      return side(r.left, r.right, innerWidth) * side(r.top, r.bottom, innerHeight) >= innerWidth * innerHeight * 0.15;
    });
  },
  byRef(ref) {
    const state = window.__tauRefState;
    const expectedKey = String((window.__tauPageConfig && window.__tauPageConfig.sessionKey) || '');
    if (!state || state.version !== 2 || state.sessionKey !== expectedKey || state.document !== document || !(state.idToElement instanceof Map)) return { error: 'none_observed' };
    const id = Number(ref);
    const el = Number.isSafeInteger(id) ? state.idToElement.get(id) : null;
    const lost = window.__tauPageState.lost;
    if (!el) return { error: lost && lost.id === id ? 'stale' : 'no_such_ref' };
    if (!this.liveInTopTree(el)) {
      window.__tauPageState.lost = { id: id, el: el };
      if (state.retired) state.retired.set(id, el);
      state.idToElement.delete(id);
      if (state.elementToId && state.elementToId.delete) state.elementToId.delete(el);
      return { error: 'stale' };
    }
    return { el };
  },
  setObservedIds(ids) {
    const state = window.__tauRefState;
    const expectedKey = String((window.__tauPageConfig && window.__tauPageConfig.sessionKey) || '');
    if (!state || state.version !== 2 || state.sessionKey !== expectedKey || state.document !== document || !(state.idToElement instanceof Map)) return { success: false, reason: 'stale_ref' };
    state.lastObservedIds = Array.from(ids || []).map(Number).filter(id => Number.isSafeInteger(id) && state.idToElement.has(id));
    return { success: true, info: { count: state.lastObservedIds.length } };
  },
  frameInfo(ref) {
    const got = this.byRef(ref);
    if (!got.el) return { success: false, reason: 'stale_ref', staleKind: this.staleKind(got), error: 'The iframe ref is stale; observe again.' };
    if (!/^(IFRAME|FRAME)$/.test(got.el.tagName)) return { success: false, reason: 'invalid_target', error: 'frame requires an iframe ref.' };
    this.scrollTo(got.el);
    return { success: true };
  },
  staleKind(got) {
    if (got && got.error === 'none_observed') return 'registry_missing';
    if (got && got.error === 'no_such_ref') return 'unknown_ref';
    return 'detached';
  },
  // scrollIntoView honours the CSS scroll-behavior property, so on a page that
  // asks for smooth scrolling it is ASYNCHRONOUS: it returns immediately and the
  // page glides into place over the next few hundred ms. Every rect read straight
  // afterwards is then the PRE-scroll rect, so hit-testing lands on whatever
  // occupies that point - usually the sticky header, which is exactly the
  // mystery 'covered by the header' failure. behavior:instant overrides the
  // page's preference; the fallback covers containers that still do not move.
  scrollTo(el, always) {
    el = tauDrawnLabel(el) || el;
    if (!always && this.atHand(el)) return;
    try {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    } catch (e) {
      try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e2) {}
    }
    const doc = el.ownerDocument || document;
    const view = doc.defaultView || window;
    const r = el.getBoundingClientRect();
    if (r.bottom > 0 && r.top < view.innerHeight) return;
    try {
      const absoluteTop = r.top + (view.scrollY || 0);
      view.scrollTo({ top: Math.max(0, absoluteTop - view.innerHeight / 2), behavior: 'instant' });
    } catch (e) {
      try { view.scrollTo(0, Math.max(0, r.top + (view.scrollY || 0) - view.innerHeight / 2)); } catch (e2) {}
    }
  },
  // In good view and free, a person acts on it where it is. Scrolling first only
  // sets the page in motion, and some pages take the scroll back at once: then
  // any free spot of it will do. What stands low is still moved up, to leave
  // room for a menu below it.
  atHand(el) {
    const spot = this.clickablePoint(el);
    if (!spot.found) return false;
    if (window.__tauPageState.slipped === el || window.__tauPageState.stays === el) return true;
    // Zoomed with two fingers, only a part of the window is on screen.
    const v = window.visualViewport || { offsetLeft: 0, offsetTop: 0, width: innerWidth, height: innerHeight, scale: 1 };
    const r = this.absRect(el), left = r.left - v.offsetLeft, top = r.top - v.offsetTop, zoomed = v.scale > 1.01 || innerWidth - v.width > 40;
    const wide = zoomed ? v.width : innerWidth, high = zoomed ? v.height : innerHeight;
    return spot.centre && left >= 0 && top >= 0 && left + r.width <= wide && top + r.height <= high && top + r.height / 2 <= high * 0.67;
  },
  // Nothing but an empty layer on top, and no dialog it could belong to.
  isShade(layer) {
    if (!layer || /^(IFRAME|FRAME|CANVAS|VIDEO|IMG|EMBED|OBJECT|INPUT|TEXTAREA|SELECT|BUTTON|A)$/.test(String(layer.tagName || '').toUpperCase())) return false;
    if (tauCollapse(layer.innerText) || (layer.querySelector && layer.querySelector('a,button,input,select,textarea,img,video,canvas,iframe'))) return false;
    return !this.deepAll('dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]').some(one => this.visible(one));
  },
  fireClick(el) {
    this.scrollTo(el);
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
      el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window, button: 0, clientX: x, clientY: y }));
    }
    if (typeof el.click === 'function') el.click();
    else el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window, button: 0, clientX: x, clientY: y }));
  },
  prepareEl(el) {
    const drawn = tauDrawnLabel(el);
    if (drawn) {
      const got = this.prepareEl(drawn);
      if (got.success) { got.label = this.label(el).slice(0, 120) || got.label; if (!el.href) got.href = undefined; return got; }
    }
    window.__tauPageState.target = el;
    this.scrollTo(el);
    const cov = this.coverageCheck(el);
    window.__tauPageState.viaWrapper = !!cov.viaWrapper;
    if (!cov.ok) {
      // Three different situations, three different answers. Guessing "an
      // overlay is blocking it" for all of them sends the caller into a
      // dismiss/retry loop that cannot work when the cause is the page's own
      // stacking order.
      let hint;
      if (cov.kind === 'offscreen') {
        // Nothing is on top of it: there is simply no part of it on screen.
        return {
          success: false,
          reason: 'element_covered',
          coverageKind: cov.kind,
          suggestedAction: 'observe',
          error: 'Target has no visible area: after scrolling to it, no part of the element lies inside the viewport'
            + (cov.scrolled ? ' (I scrolled ' + Math.abs(cov.scrolled) + 'px trying to bring it in)' : '')
            + '. It may be hidden by a collapsed container, animating in, or laid out off-screen. Scroll, wait, or resize the viewport, then re-observe.',
        };
      }
      if (el.tagName === 'SELECT') {
        // The page paints a label of its own over the real list.
        return {
          success: false,
          reason: 'element_covered',
          coverageKind: 'list',
          suggestedAction: 'fill',
          error: 'This is a drop-down list under a label of the page. Choose with fill on this ref. It holds: ' + (this.choices() || 'nothing yet') + '.',
        };
      }
      if (cov.kind === 'frame') {
        hint = ' It shows an iframe: enter that with the frame action, answer it there, then retry.';
      } else if (cov.kind === 'modal') {
        hint = ' A dialog, drawer or full-page layer is open above it'
          + (cov.openOverlays > 1 ? ' (' + cov.openOverlays + ' layers are open — close the topmost first)' : '')
          + (cov.closable === false ? ', without a close button.' : '. Use the dismiss action, then re-observe and retry with a fresh ref.');
      } else if (cov.kind === 'fixed') {
        hint = ' That is fixed or sticky page furniture, and it stays put when the page scrolls.'
          + (cov.scrolled ? ' I scrolled ' + Math.abs(cov.scrolled) + 'px to get out from under it and it still covers every point of the target.' : ' The page cannot scroll far enough to clear it.')
          + ' Scroll the page yourself, resize taller, or act on a different element.';
      } else if (cov.kind === 'offscreen') {
        hint = ' The target has no point inside the viewport. Scroll it into view or resize the viewport first.';
      } else {
        hint = ' I tried ' + (cov.sampled || 1) + ' points across the target and every one landed on that element'
          + (cov.zIndex ? ' (z-index ' + cov.zIndex + ')' : '')
          + '. It is a normal element painted above the target, not a dialog — dismissing will not help and retrying the same click will fail the same way.'
          + ' This is a stacking (z-index) defect in the page: report it, or act on the covering element instead.';
      }
      return {
        success: false,
        reason: 'element_covered',
        covering: cov.covering,
        suggestedAction: cov.dismissible ? 'dismiss' : 'observe',
        coverageKind: cov.kind,
        closable: cov.closable,
        shade: !!cov.shade,
        error: 'Target is covered by: ' + cov.covering + '.' + hint,
      };
    }
    const link = el.closest ? el.closest('a[href]') : null;
    const href = link && link.href && !String(link.href).startsWith('javascript:') ? String(link.href) : undefined;
    // coverageCheck works in the element's own document, the mouse in the top
    // window: the real press must land on the very point that was tested.
    const own = el.getBoundingClientRect(), at = tauPlaceOf(el);
    const pointX = at.x + (cov.x != null ? cov.x : own.left + own.width / 2) * at.kx;
    const pointY = at.y + (cov.y != null ? cov.y : own.top + own.height / 2) * at.ky;
    return {
      success: true,
      x: Math.round(pointX * 100) / 100,
      y: Math.round(pointY * 100) / 100,
      href,
      label: this.label(el).slice(0, 120),
      tag: el.tagName.toLowerCase(),
      offCentre: !!cov.offCentre,
      around: !!cov.viaWrapper,
      scrolled: cov.scrolled || 0,
      recovered: !!cov.recovered,
    };
  },
  // What the pressed drop-down list offers: the browser draws it outside of the page.
  choices() {
    const el = window.__tauPageState.target;
    const all = el && el.tagName === 'SELECT' ? Array.from(el.options).filter(o => !o.disabled && !o.hidden).map(o => tauCollapse(o.label || o.text)).filter(Boolean) : [];
    let said = '', n = 0;
    while (n < all.length && said.length + all[n].length < 600) said += (n ? ' | ' : '') + all[n++];
    return said && said + (n < all.length ? ' | … (' + (all.length - n) + ' more)' : '');
  },
${PAGE_MEANT_JS}
  prepareRef(ref) {
    const got = this.byRef(ref);
    if (got.error === 'none_observed') return { success: false, reason: 'stale_ref', staleKind: this.staleKind(got), error: 'No observation registry on this page. Run observe first.' };
    if (got.error === 'no_such_ref') return { success: false, reason: 'stale_ref', staleKind: this.staleKind(got), error: 'No element with ref @' + ref + ' in the last observation.' };
    if (got.error === 'stale') return { success: false, reason: 'stale_ref', staleKind: this.staleKind(got), error: 'Element @' + ref + ' is no longer in the page (DOM changed). Re-observe.' };
    return this.prepareEl(got.el);
  },
  prepareText(text, nth, page = document) {
    const needle = tauPlain(text);
    if (!needle) return { success: false, reason: 'no_match', error: 'Missing text' };
    const literal = needle.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&');
    const edge = '[^\\\\p{L}\\\\p{N}]';
    const wordRe = new RegExp('(^|' + edge + ')' + literal + '($|' + edge + ')', 'u');
    const negRe = new RegExp('(^|' + edge + ")(no |not |un|dis|don't |do not |never |nao |n\\u00e3o )" + literal, 'u');
    const NEG_SCORE = 900;
    const score = (words) => words === needle ? 0 : negRe.test(words) ? NEG_SCORE : wordRe.test(words) ? 1 : 5;
    const said = (el) => tauPlain(el.innerText === undefined ? el.textContent : el.innerText);
    const shown = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && (el.checkVisibility ? el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) : this.visible(el));
    };
    const control = 'a,button,[role=button],[role=link]';
    const found = [];
    const add = (el) => {
      const target = el.closest(control) || el;
      let one = found.find(known => known.el === target);
      // The same words may stand on a button and in a sentence: what can be pressed comes first.
      if (!one) found.push(one = { el: target, score: 99, begins: 1, long: Infinity, plain: this.pressable(el) ? 0 : getComputedStyle(el).cursor === 'pointer' ? 1 : 2 });
      for (const words of [tauPlain(this.label(el)), said(el)]) {
        if (!words.includes(needle)) continue;
        const fits = score(words);
        one.score = fits === NEG_SCORE || one.score === NEG_SCORE ? NEG_SCORE : Math.min(one.score, fits);
        if (words.startsWith(needle)) one.begins = 0;
        one.long = Math.min(one.long, words.length);
      }
    };
    // By name: controls, fields, and whatever else the page has given one, as the cells of a calendar.
    for (const el of this.deepAll(control + ',input,textarea,select,[contenteditable="true"],[role=textbox],[tabindex]:not([tabindex="-1"]),[aria-label],[aria-labelledby],[title]', page)) {
      if (tauPlain(this.label(el)).includes(needle) && this.visible(el)) add(el);
    }
    // By words on the page: the innermost element that holds them, be it a cell, a heading or a drawing.
    const dig = (el) => {
      const inner = Array.from(el.children).filter(child => said(child).includes(needle) && getComputedStyle(child).display !== 'none').filter(dig);
      if (inner.length) return true;
      if (!shown(el)) return false;
      add(el);
      return true;
    };
    for (const root of [page.body].concat(this.deepAll('*', page).map(el => el.shadowRoot))) {
      for (const top of root ? Array.from(root === page.body ? [root] : root.children) : []) if (said(top).includes(needle)) dig(top);
    }
    found.sort((a, b) => a.score - b.score || a.plain - b.plain || a.begins - b.begins || a.long - b.long || (a.el.compareDocumentPosition(b.el) & 4 ? -1 : 1));
    const best = found[Math.max(0, Number(nth || 1) - 1)];
    if (!best) {
      // The list cuts long names.
      const whole = needle.replace(/ ?(\\u2026|\\.\\.\\.)$/, '');
      if (whole !== needle) return this.prepareText(whole, nth, page);
      // Then it may stand in a frame; into those of other sites only the frame action leads.
      for (const frame of this.deepAll('iframe,frame', page)) {
        let inner = null;
        try { inner = this.visible(frame) && frame.contentDocument; } catch (e) {}
        const got = inner && inner.body && this.prepareText(text, nth, inner);
        if (got && got.reason !== 'no_match') return got;
      }
      return { success: false, reason: 'no_match', error: 'No visible element contains text: ' + text };
    }
    if (best.score >= NEG_SCORE) return { success: false, reason: 'no_match', error: 'Only negated matches found for "' + text + '" (e.g. "' + this.label(best.el).slice(0, 60) + '"). Observe and click by ref instead.' };
    let prepared = this.prepareEl(best.el);
    const over = prepared.reason === 'element_covered' ? this.cardControl(best.el) : null;
    if (over) prepared = this.prepareEl(over);
    // How many fit as well as this one. Several mean the caller is relying on
    // ordering that the page is free to change.
    prepared.matches = found.filter(one => one.score === best.score && one.plain === best.plain && one.begins === best.begins).length;
    prepared.button = this.buttonName(over || best.el);
    return prepared;
  },
  pressable(el) {
    return el.closest('a,button,input,textarea,select,label,summary,[role=button],[role=link],[role=tab],[role=option],[role^=menuitem],[role=treeitem],[role=checkbox],[role=radio],[role=switch],[onclick]');
  },
  // What a press there would set off, by its whole name.
  buttonName(el) {
    const button = this.pressable(el);
    return button ? this.label(button).slice(0, 200) : undefined;
  },
  // The see-through link or button that lies over a whole card. Whoever presses
  // the words of the card presses that.
  cardControl(el) {
    const r = el.getBoundingClientRect(), top = this.hitScope(el).elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    const over = top && (top.closest('a[href],button,input,label,[role=button],[role=link],[onclick]') || (getComputedStyle(top).cursor === 'pointer' ? top : null));
    let card = over;
    while (card && !card.contains(el)) card = card.parentElement;
    if (!card || card === over) return null;
    const all = card.getBoundingClientRect(), part = over.getBoundingClientRect();
    return part.width * part.height > all.width * all.height / 2 ? over : null;
  },
  // Why an action might have left the page unchanged. Read from the element's
  // own state, so it works for a native <select>, an ARIA toggle, or any
  // component library that exposes state through data-state.
  explainState(ref) {
    const got = this.byRef(ref);
    if (!got || !got.el) return { known: false };
    const el = got.el;
    const attr = name => (el.getAttribute ? el.getAttribute(name) : null);
    const reasons = [];
    if (el.disabled === true || attr('aria-disabled') === 'true') reasons.push('the control is disabled');
    if (attr('aria-pressed') === 'true') reasons.push('it was already pressed (aria-pressed="true")');
    if (attr('aria-selected') === 'true') reasons.push('it was already selected (aria-selected="true")');
    if (attr('aria-checked') === 'true') reasons.push('it was already checked (aria-checked="true")');
    if (attr('aria-expanded') === 'true') reasons.push('it was already expanded (aria-expanded="true")');
    const state = attr('data-state');
    if (state && /^(checked|active|selected|on|open)$/i.test(state)) {
      reasons.push('it was already active (data-state="' + state + '")');
    }
    if (String(el.tagName).toUpperCase() === 'OPTION' && el.selected) {
      reasons.push('that option was already the selected one');
    }
    const select = el.closest ? el.closest('select') : null;
    if (select) {
      reasons.push('it belongs to a <select>, which fires no change event when the value does not change');
    }
    let style = null;
    try { style = getComputedStyle(el); } catch (e) { style = null; }
    if (style && style.pointerEvents === 'none') reasons.push('its computed pointer-events is none');
    const href = attr('href');
    if (href === '#' || (href && href.indexOf('javascript:') === 0)) {
      reasons.push('its href is a placeholder (' + href + ')');
    }
    return {
      known: reasons.length > 0,
      reasons: reasons,
      label: this.label(el).slice(0, 60),
      tag: String(el.tagName || '').toLowerCase(),
    };
  },
  // What lies on top there, inside web components and frames of the same site as well.
  elementAt(x, y) {
    let el = null, scope = document, at = { x: 0, y: 0, kx: 1, ky: 1 };
    for (let guard = 0; guard < 10; guard++) {
      const inner = scope.elementFromPoint((x - at.x) / at.kx, (y - at.y) / at.ky);
      if (!inner || inner === el) break;
      el = inner;
      if (el.shadowRoot) { scope = el.shadowRoot; continue; }
      let page = null;
      try { page = /^I?FRAME$/.test(el.tagName) && el.contentDocument; } catch (e) {}
      if (!page) break;
      at = tauFramePlace(el, at);
      scope = page;
    }
    return el;
  },
  labelAt(x, y) {
    const el = this.elementAt(x, y);
    if (!el) return { found: false };
    return { found: true, label: this.label(el).slice(0, 120), tag: el.tagName.toLowerCase(), button: this.buttonName(el) };
  },
  // The buttons a held mouse would press on its way: those it goes down on and
  // comes up on again.
  pressedBetween(ends) {
    return ends.flatMap(([from, to]) => {
      const a = this.elementAt(from.x, from.y), b = this.elementAt(to.x, to.y);
      const button = a && b && this.pressable(a);
      return button && button === this.pressable(b) ? [this.buttonName(a)] : [];
    });
  },
  fallbackClickRef(ref) {
    const got = ref == null ? { el: window.__tauPageState.target } : this.byRef(ref);
    if (!got.el) return { success: false, reason: 'stale_ref', staleKind: this.staleKind(got), error: 'Ref @' + ref + ' cannot be resolved.' };
    this.fireClick(got.el);
    return { success: true, info: { synthetic: true } };
  },
  fieldValue(el) {
    if (el && typeof el.value === 'string') return el.value;
    if (el && (el.isContentEditable || el.getAttribute('role') === 'textbox')) return el.innerText || el.textContent || '';
    return '';
  },
  editableTarget(el) {
    if (!el) return null;
    if (/^I?FRAME$/.test(el.tagName)) { try { const page = el.contentDocument.body; return page.isContentEditable ? page : null; } catch (e) { return null; } }
    if (el.matches && (el.matches('input,textarea,select,[contenteditable="true"],[role=textbox]') || el.isContentEditable)) return el;
    return el.closest && el.closest('input,textarea,select,[contenteditable="true"],[role=textbox]');
  },
  insertText(el, value) {
    // React/Vue controlled inputs: set through the prototype setter and emit a
    // representative key/input/change sequence so the framework registers it.
    const setter = Object.getOwnPropertyDescriptor(el.constructor.prototype, 'value')?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
    const keyOpts = { bubbles: true, cancelable: true, key: value.slice(-1) || 'a' };
    el.dispatchEvent(new KeyboardEvent('keydown', keyOpts));
    el.dispatchEvent(new InputEvent('input', { bubbles: true, data: value, inputType: 'insertText' }));
    el.dispatchEvent(new KeyboardEvent('keyup', keyOpts));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  },
  // Verified fill: reads the real value back afterwards, so a swallowed write
  // (disabled/custom widget) reports failure instead of fake success. Lenient
  // on purpose: masked fields (phone/date) reformat the text and still pass.
  fillRef(ref, value) {
    const got = this.byRef(ref);
    if (got.error === 'none_observed' || got.error === 'no_such_ref') return { success: false, reason: 'stale_ref', staleKind: this.staleKind(got), error: 'No element with ref @' + ref + ' in the last observation. Re-observe.' };
    if (got.error === 'stale') return { success: false, reason: 'stale_ref', staleKind: this.staleKind(got), error: 'Element @' + ref + ' is no longer in the page. Re-observe.' };
    let el = this.editableTarget(got.el) || got.el;
    // A wrapper that only calls itself a text box holds the real one.
    if (!('value' in el) && !el.isContentEditable && !el.editContext) el = el.querySelector('input:not([type=hidden]),textarea,[contenteditable="true"]') || el;
    if (el.tagName === 'SELECT') return this.selectOption(el, value, ref);
    if (!this.editableTarget(el)) return { success: false, reason: 'not_editable', error: 'Element @' + ref + ' (' + el.tagName.toLowerCase() + ' "' + this.label(el).slice(0, 40) + '") is not an editable field.' };
    this.scrollTo(el);
    const before = this.deepActive();
    el.focus();
    // A rich text box keeps its own copy of the text, and code editors show
    // theirs elsewhere: what a script puts in arrives twice, in part or not at
    // all. They get it like from a person, by the keyboard.
    // The same for a text that is longer than the box: a code shared by six of
    // them, or more than the field allows.
    window.__tauPageState.held = tauCollapse(this.fieldValue(el));
    const room = this.shareOf(el) || (el.maxLength > 0 ? el.maxLength : 0);
    if (el.isContentEditable || tauHelperBox(el) || !('value' in el) || (room && String(value ?? '').length > room)) {
      // The keys go where the focus is, and that must not be some other field.
      const holds = this.deepActive();
      if (!holds || (holds === before && !this.composedContains(el, holds))) return { success: false, reason: 'not_editable', error: 'Element @' + ref + ' ("' + this.label(el).slice(0, 40) + '") does not take the keyboard. Click it and observe, the real field may open then.' };
      return { success: true, info: { ref: Number(ref), tag: el.tagName.toLowerCase(), byHand: true, terminal: tauHelperBox(el) && /\\bx?term(inal)?\\b/i.test(el.className + ' ' + this.label(el)) } };
    }
    const want = String(value ?? '');
    this.insertText(el, want);
    const gotValue = this.fieldValue(el);
    const format = { date: '2026-12-31', time: '23:59', month: '2026-12', week: '2026-W52', 'datetime-local': '2026-12-31T23:59', number: '12.5', color: '#ff8800' }[String(el.type || '').toLowerCase()];
    if (want && !gotValue && format) return { success: false, reason: 'not_editable', error: 'Field @' + ref + ' is a ' + el.type + ' field and refused "' + want.slice(0, 40) + '". It takes this form: ' + format + '.' };
    if (want && !gotValue) return { success: false, reason: 'not_editable', error: 'Field @' + ref + ' stayed empty — it did not accept the text (disabled or custom widget). Try clicking it first, or use a different element.' };
    const secret = String(el.type || '').toLowerCase() === 'password';
    return { success: true, info: { ref: Number(ref), tag: el.tagName.toLowerCase(), valueLength: gotValue.length, verified: gotValue === want, now: gotValue === want || secret ? undefined : gotValue.slice(0, 80), late: this.answersLate(el) } };
  },
  // What is wrong with a box filled by the keyboard, if anything.
  filledWrong(ref, value) {
    // A box may only stand for the real field, and open it when it gets the focus.
    const own = this.fieldOf(ref), el = this.editableTarget(this.deepActive()) || own;
    if (!el || !el.isConnected) return null;
    if (el.type === 'password') return el.value.length === String(value).length ? null : { say: 'The field took ' + el.value.length + ' of ' + String(value).length + ' characters.' };
    const want = tauCollapse(value), helper = tauHelperBox(el), now = tauCollapse(helper ? (tauDrawnLabel(el) || el).innerText : this.fieldValue(el));
    // An editor shows only the lines that fit, with its line numbers.
    if (helper) return !want || String(value).split('\\n').some(line => tauCollapse(line) && now.includes(tauCollapse(line))) ? null : { say: 'The editor does not show this text. Check it with a screenshot.' };
    if (now === want) return null;
    if (this.shareOf(el) && this.deepAll('input').map(one => one.type === el.type ? one.value : '').join('').includes(want.replace(/ /g, ''))) return null;
    if (el === own && now === window.__tauPageState.held) return { failed: true, say: 'Field @' + ref + ' kept its old text. It is not a box that takes text by itself: click it and observe, the real field may open then.' };
    return { say: 'The field now reads "' + now.slice(0, 80) + '", not exactly what was asked.' };
  },
  selectOption(el, value, ref) {
    const want = tauPlain(value);
    const options = Array.from(el.options || []);
    const match = options.find(o => tauPlain(o.value) === want)
      || options.find(o => tauPlain(o.label || o.text) === want)
      || (want && options.find(o => tauPlain(o.label || o.text).includes(want)));
    if (!match) return { success: false, reason: 'no_match', error: 'No option matching "' + value + '" in select @' + ref + '. Options: ' + options.slice(0, 20).map(o => o.label || o.text || o.value).join(' | ').slice(0, 300) };
    const setter = Object.getOwnPropertyDescriptor(el.constructor.prototype, 'value')?.set;
    if (setter) setter.call(el, match.value); else el.value = match.value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { success: true, info: { ref: Number(ref), tag: 'select', selected: match.label || match.text || match.value } };
  },
  verifyTyped() {
    const el = this.editableTarget(this.deepActive());
    const arrived = tauWatch.seen > tauWatch.at;
    if (!el) return { length: 0, arrived: arrived };
    return { length: this.fieldValue(el).length, arrived: arrived };
  },
  focusedFieldMetadata() {
    if (!document.hasFocus()) return { sensitive: true };
    const el = this.editableTarget(this.deepActive());
    if (!el) return { sensitive: true };
    return { type: String(el.type || '').toLowerCase(), name: el.getAttribute('name') || '', id: el.id || '', autocomplete: el.getAttribute('autocomplete') || '', aria: el.getAttribute('aria-label') || '', text: tauFieldName(el).slice(0,120), placeholder: el.getAttribute('placeholder') || '' };
  },
  fieldMetadataOfRef(ref) {
    const got = this.byRef(ref);
    const el = got.el && this.editableTarget(got.el);
    if (!el) return { sensitive: true };
    return { type: String(el.type || '').toLowerCase(), name: [el.getAttribute('name'),el.id].filter(Boolean).join(' '), autocomplete: el.getAttribute('autocomplete') || '', aria: el.getAttribute('aria-label') || '', text: tauFieldName(el).slice(0,120), placeholder: el.getAttribute('placeholder') || '' };
  },
  scrollToRef(ref) {
    const got = this.byRef(ref);
    if (got.error) return { success: false, reason: 'stale_ref', staleKind: this.staleKind(got), error: 'Element @' + ref + ' cannot be resolved (DOM changed). Re-observe.' };
    this.scrollTo(got.el, true);
    return { success: true, info: { scrolledTo: this.label(got.el).slice(0, 60) || got.el.tagName.toLowerCase(), y: Math.round(window.scrollY) } };
  },
  // Viewport rect (with a small margin) of @ref for an element screenshot.
  rectOfRef(ref) {
    const got = this.byRef(ref);
    if (got.error) return { success: false, reason: 'stale_ref', staleKind: this.staleKind(got), error: 'Element @' + ref + ' cannot be resolved (DOM changed). Re-observe.' };
    this.scrollTo(got.el, true);
    const r = this.absRect(tauDrawnLabel(got.el) || got.el);
    return { success: true, info: { x: Math.max(0, Math.round(r.left) - 4), y: Math.max(0, Math.round(r.top) - 4), w: Math.min(Math.round(r.width) + 8, innerWidth), h: Math.min(Math.round(r.height) + 8, innerHeight) } };
  },
  // Rect of @ref WITHOUT scrolling it into view (drag targets: scrolling the
  // target would move the just-centered source).
  middleOf(el) {
    const r = this.absRect(tauDrawnLabel(el) || el);
    return [r.left + r.width / 2, r.top + r.height / 2];
  },
  // What is in the window together with the place it goes to stays where it is:
  // scrolling it into better view would move that place out. 'goal' is a ref or a spot.
  // What the window shows of the page. Zoomed with two fingers, that is only a part of it.
  shownPart() {
    const v = window.visualViewport;
    return v && v.scale > 1.01 ? [v.offsetLeft, v.offsetTop, v.offsetLeft + v.width, v.offsetTop + v.height] : [0, 0, innerWidth, innerHeight];
  },
  prepareDrag(ref, goal) {
    const held = this.byRef(ref).el, to = typeof goal === 'number' ? this.byRef(goal).el : null, end = to ? this.middleOf(to) : goal;
    const [left, top, right, bottom] = this.shownPart();
    const seen = at => at.length === 2 && at[0] > left && at[1] > top && at[0] < right && at[1] < bottom;
    if (held && Array.isArray(end) && seen(end) && seen(this.middleOf(held))) window.__tauPageState.stays = held;
    try { return this.prepareRef(ref); } finally { window.__tauPageState.stays = null; }
  },
  // Too far apart for one window: while the thing is held, the page brings the place it goes to.
  async bringGoal(goal) {
    const el = typeof goal === 'number' ? this.byRef(goal).el : null, x = scrollX, y = scrollY;
    if (el) this.scrollTo(el, true);
    else if (Array.isArray(goal)) window.scrollBy({ left: goal[0] < 0 || goal[0] > innerWidth ? goal[0] - innerWidth / 2 : 0, top: goal[1] < 0 || goal[1] > innerHeight ? goal[1] - innerHeight / 2 : 0, behavior: 'instant' });
    await this.frameTick();
    if (el) await this.steady(el);
    const at = el ? this.middleOf(el) : Array.isArray(goal) ? [goal[0] - scrollX + x, goal[1] - scrollY + y] : null;
    return at && { x: Math.round(at[0]), y: Math.round(at[1]), shown: this.shownPart() };
  },
  rectOfRefNoScroll(ref) {
    const got = this.byRef(ref);
    if (got.error) return { success: false, reason: 'stale_ref', staleKind: this.staleKind(got), error: 'Element @' + ref + ' cannot be resolved (DOM changed). Re-observe.' };
    const r = this.absRect(tauDrawnLabel(got.el) || got.el);
    return { success: true, info: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) } };
  },
  // Closes the topmost modal/dialog/drawer/popup. Finds the highest-stacked
  // overlay container, then its close control (X / aria-label close / role
  // button in a dialog). Returns what it closed, or a miss so the caller can
  // fall back to the Escape key from the Node side. This is the first-class
  // way out of a QuickView/lightbox — far more reliable than guessing where
  // the X sits and clicking coordinates.
  overlayPaintRank(el) {
    const doc = el.ownerDocument || document;
    const view = doc.defaultView || window;
    const r = el.getBoundingClientRect();
    const points = [
      [Math.min(Math.max(r.left + r.width / 2, 1), view.innerWidth - 1), Math.min(Math.max(r.top + r.height / 2, 1), view.innerHeight - 1)],
      [Math.min(Math.max(r.right - 12, 1), view.innerWidth - 1), Math.min(Math.max(r.top + 12, 1), view.innerHeight - 1)],
    ];
    let rank = 1000000;
    if (typeof doc.elementsFromPoint !== 'function') return rank;
    for (const [x, y] of points) {
      let stack = [];
      try { stack = Array.from(doc.elementsFromPoint(x, y)); } catch (e) {}
      const index = stack.findIndex(node => node === el || (el.contains && el.contains(node)));
      if (index >= 0) rank = Math.min(rank, index);
    }
    return rank;
  },
  overlayCandidates() {
    const out = [];
    const seen = new Set();
    const add = (el, provenance) => {
      if (!el || seen.has(el) || !el.isConnected || !this.visible(el)) return;
      seen.add(el);
      out.push({ el, provenance: !!provenance, rank: this.overlayPaintRank(el) });
    };
    const saved = window.__tauPageState && window.__tauPageState.lastBlocker;
    if (saved && Date.now() - Number(saved.at || 0) < 120000 && saved.scope) {
      const currentScope = this.findOverlayScope(saved.scope) || saved.scope;
      if (this.semanticOverlay(currentScope) || this.geometryOverlay(currentScope, true)) add(currentScope, true);
    }
    const semanticSelector = '[role="dialog"],[aria-modal="true"],[class*="modal" i],[class*="popup" i],[class*="dialog" i],[class*="lightbox" i],[class*="drawer" i],[class*="overlay" i],[id*="modal" i],[id*="popup" i]';
    try {
      for (const el of document.querySelectorAll(semanticSelector)) add(el, false);
    } catch (e) {}
    // Page-wide geometry is deliberately conservative. A side panel is only
    // eligible after coverageCheck proved that exact layer blocked a target.
    try {
      for (const el of document.querySelectorAll('body *')) {
        if (this.geometryOverlay(el, false)) add(el, false);
      }
    } catch (e) {}
    out.sort((a, b) => {
      if (a.provenance !== b.provenance) return a.provenance ? -1 : 1;
      if (a.rank !== b.rank) return a.rank - b.rank;
      if (a.el.compareDocumentPosition && (a.el.compareDocumentPosition(b.el) & 4)) return 1;
      return -1;
    });
    return out.map(item => item.el);
  },
  closeControl(scope) {
    const usable = el => !!el && this.visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true';
    const CLOSE_SEL = 'button[aria-label*="close" i],button[title*="close" i],[aria-label*="close" i][role="button"],a[aria-label*="close" i],[data-dismiss],[data-testid*="close" i],.close,.modal-close,.mfp-close,.dialog-close,button[class*="close" i]';
    let candidates = [];
    try { candidates = Array.from(scope.querySelectorAll(CLOSE_SEL)); } catch (e) {}
    let closer = candidates.find(usable) || null;
    const controls = Array.from(scope.querySelectorAll ? scope.querySelectorAll('button,a[role="button"],[role="button"]') : []).filter(usable);
    if (!closer) {
      const CLOSE_TXT = /^(x|\\u00d7|\\u2715|\\u2716|\\u2573|close|dismiss|no thanks|no,?\\s*thanks)$/i;
      closer = controls.find(el => CLOSE_TXT.test(this.label(el)) || this.closeIconHint(el)) || null;
    }
    if (!closer) {
      const sr = scope.getBoundingClientRect();
      const destructive = /\\b(delete|remove|trash|checkout|pay|purchase|submit)\\b/i;
      const corner = controls.filter(el => {
        const r = el.getBoundingClientRect();
        const label = this.label(el);
        const small = r.width >= 12 && r.height >= 12 && r.width <= 72 && r.height <= 72;
        const nearTop = r.top <= sr.top + Math.min(110, sr.height * 0.22);
        const nearEdge = r.left <= sr.left + Math.min(110, sr.width * 0.25)
          || r.right >= sr.right - Math.min(110, sr.width * 0.25);
        const iconOnly = !!(el.querySelector && el.querySelector('svg,use,i,[data-icon]')) && label.length <= 12;
        return small && nearTop && nearEdge && iconOnly && !destructive.test(label);
      });
      if (corner.length === 1) closer = corner[0];
    }
    return closer;
  },
  // Whether one of the open layers can simply be closed. If not, they are kept in mind: they want an answer.
  closable(layers) {
    const can = layers.some(layer => this.closeControl(layer));
    window.__tauPageState.unclosed = can ? [] : layers;
    return can;
  },
  // The layers that nothing closes: is one still open, and which of the listed controls does it hold?
  unclosedLayer() {
    const state = window.__tauRefState, known = window.__tauPageState.unclosed || [];
    const open = this.overlayCandidates().filter(layer => known.includes(layer));
    const held = layer => ((state && state.lastObservedIds) || []).filter(id => this.composedContains(layer, state.idToElement.get(id)));
    return { open: open.length > 0, ids: open.map(held).find(ids => ids.length) || [] };
  },
  dismissTopOverlay() {
    const containers = this.overlayCandidates();
    if (containers.length === 0) return { success: false, reason: 'no_overlay', error: 'No modal/overlay is currently open.' };
    for (const top of containers) {
      const closer = this.closeControl(top);
      if (!closer) continue;
      const label = this.label(closer) || closer.getAttribute('aria-label') || 'close';
      this.fireClick(closer);
      return { success: true, info: { closed: String(label).slice(0, 40), overlay: this.describeEl(top).slice(0, 100) } };
    }
    this.closable(containers);
    return { success: false, reason: 'no_close_button', error: 'Found an overlay but no obvious close control. Try the Escape key (press Escape), or click its close control by ref after observing.' };
  },
  // Waits until a CSS selector or a text substring appears (or, with gone=true,
  // disappears). "Appears" means present AND visible, so a spinner that goes
  // display:none counts as gone.
  async waitForCondition(selector, text, gone, timeoutMs) {
    const timeout = Number(timeoutMs || 5000);
    const start = Date.now();
    const probe = () => {
      if (selector) {
        let found = null;
        try { found = document.querySelector(selector); } catch (e) { return { bad: 'Invalid selector: ' + selector }; }
        if (!found) found = this.deepAll(selector)[0] || null;
        const present = !!found && this.visible(found);
        return { met: gone ? !present : present };
      }
      if (text) {
        // A line break or an unbreakable space, as in most prices, reads like any other space.
        const needle = tauPlain(text);
        const holds = words => tauPlain(words).includes(needle);
        const has = holds(document.body && document.body.innerText) || holds(this.shadowText())
          // On screen as well: what a field holds, and the frames of this site.
          || this.deepAll('input,textarea,select').some(field => this.visible(field) && holds(tauShownValue(field)))
          || this.deepAll('iframe,frame').some(frame => { try { return this.visible(frame) && holds(frame.contentDocument.body.innerText); } catch (e) { return false; } });
        return { met: gone ? !has : has };
      }
      return { bad: 'Nothing to wait for: give a selector or a text.' };
    };
    while (Date.now() - start < timeout) {
      const v = probe();
      if (v.bad) return { success: false, error: v.bad };
      if (v.met) return { success: true, info: { waitedMs: Date.now() - start } };
      await new Promise(r => setTimeout(r, 150));
    }
    const what = selector ? 'selector ' + selector : 'text "' + text + '"';
    return { success: false, reason: 'timeout', error: 'Timed out after ' + timeout + 'ms waiting for ' + what + (gone ? ' to disappear' : ' to appear') };
  },
  // Resolves the actual <input type=file> for an upload targeted at @ref: the
  // ref itself, its label's control, a descendant, or one in the same form.
  // Parks it in window.__tauUploadInput so the Node side can take an objectId.
  resolveFileInput(ref) {
    const got = this.byRef(ref);
    if (got.error) return { success: false, reason: 'stale_ref', staleKind: this.staleKind(got), error: 'Element @' + ref + ' cannot be resolved (DOM changed). Re-observe.' };
    let el = got.el;
    const isFile = (n) => !!n && n.tagName === 'INPUT' && n.type === 'file';
    if (!isFile(el)) {
      let cand = null;
      if (el.tagName === 'LABEL' && isFile(el.control)) cand = el.control;
      if (!cand && el.querySelector) cand = el.querySelector('input[type=file]');
      if (!cand && el.closest) {
        const lab = el.closest('label');
        if (lab && isFile(lab.control)) cand = lab.control;
      }
      if (!cand && el.closest) {
        const form = el.closest('form');
        if (form) cand = form.querySelector('input[type=file]');
      }
      if (!isFile(cand)) return { success: false, reason: 'no_match', error: '@' + ref + ' is not a file input and no file input was found near it. Observe and target the file input itself (it may appear after clicking an upload button).' };
      el = cand;
    }
    window.__tauUploadInput = el;
    return { success: true, info: { multiple: !!el.multiple, accept: el.getAttribute('accept') || undefined } };
  },
  // HTML5 drag-and-drop fallback (dragstart→dragenter→dragover→drop→dragend
  // with a shared DataTransfer) for when the real mouse drag visibly did
  // nothing — kanban/list libraries listen to these events, not mouse events.
  syntheticDrag(fromRef, toRef) {
    const a = this.byRef(fromRef);
    const b = this.byRef(toRef);
    if (a.error || b.error) return { success: false, reason: 'stale_ref', staleKind: this.staleKind(a.error ? a : b), error: 'Drag refs cannot be resolved (DOM changed). Re-observe.' };
    const src = a.el, dst = b.el;
    const dt = new DataTransfer();
    try { dt.setData('text/plain', (src.innerText || '').slice(0, 100)); } catch (e) {}
    const fire = (el, type) => {
      const r = el.getBoundingClientRect();
      el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
    };
    fire(src, 'dragstart'); fire(dst, 'dragenter'); fire(dst, 'dragover'); fire(dst, 'drop'); fire(src, 'dragend');
    return { success: true, info: { synthetic: true } };
  },
  // Draws @N badges over the elements of the last observation so a screenshot
  // shows which visual thing each ref is. Removed right after capture.
  annotate() {
    this.clearAnnotations();
    const state = window.__tauRefState;
    const expectedKey = String((window.__tauPageConfig && window.__tauPageConfig.sessionKey) || '');
    const ids = state && state.version === 2 && state.sessionKey === expectedKey && state.document === document && Array.isArray(state.lastObservedIds)
      ? state.lastObservedIds
      : [];
    if (!(state && state.idToElement instanceof Map) || ids.length === 0) return { success: false, reason: 'none_observed', error: 'Nothing observed yet on this page. Run observe first, then screenshot with annotate.' };
    const wrap = document.createElement('div');
    wrap.id = '__tau_annotations';
    wrap.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
    let n = 0;
    ids.forEach(id => {
      const el = state.idToElement.get(id);
      if (!el || !this.liveInTopTree(el)) return;
      const r = this.absRect(tauDrawnLabel(el) || el);
      if (r.width < 2 || r.height < 2) return;
      if (r.top > innerHeight || r.left > innerWidth || r.top + r.height < 0 || r.left + r.width < 0) return;
      const box = document.createElement('div');
      box.style.cssText = 'position:fixed;pointer-events:none;border:1.5px solid rgba(220,20,60,.85);border-radius:3px;left:' + Math.round(r.left) + 'px;top:' + Math.round(r.top) + 'px;width:' + Math.round(r.width) + 'px;height:' + Math.round(r.height) + 'px;';
      const tag = document.createElement('span');
      tag.textContent = '@' + id;
      tag.style.cssText = 'position:absolute;left:-2px;top:-14px;background:rgba(220,20,60,.92);color:#fff;font:600 10px/12px monospace;padding:0 3px;border-radius:2px;';
      box.appendChild(tag);
      wrap.appendChild(box);
      n++;
    });
    document.body.appendChild(wrap);
    return { success: true, info: { labeled: n } };
  },
  clearAnnotations() {
    const w = document.getElementById('__tau_annotations');
    if (w) w.remove();
    return { success: true };
  },
${READ_HELPERS_JS}
  // Readable-content extraction (the read action): walks the rendered DOM and
  // serializes it as compact markdown — headings, paragraphs, lists, tables,
  // code fences, links as [text](url). This is how the model READS a page
  // (articles, docs, search results) without burning tokens on screenshots.
  // A page ends at a paragraph or sentence boundary. With an anchor (the text
  // that ended the previous page) the read continues from wherever that text
  // is now, so content that moved in between is neither repeated nor skipped.
  readPage(selector, offset, maxChars, anchor) {
    const seenLinks = new Set();
    // Click-tracking parameters say where a click came from, never what opens.
    const TRACKING = /^(utm_\\w+|fbclid|gclid|gbraid|wbraid|dclid|msclkid|yclid|twclid|ttclid|igshid|mc_[ce]id|_ga|_gl|_hs\\w+)$/i;
    // Without these a link no longer opens.
    const NEEDED = /token|signature|credential|secret|hmac|jwt|expires|(api|auth|access)[-_]?key|(^|[-_.])(sig|sign|hash|auth|key|policy)([-_.]|$)/i;
    const leadsOn = (value) => /^(https?:)?[/]/i.test(value);
    const wholeLink = (href) => {
      try {
        const url = new URL(href, location.href);
        for (const key of Array.from(url.searchParams.keys())) if (TRACKING.test(key)) url.searchParams.delete(key);
        const parts = Array.from(url.searchParams.entries()).sort((a, b) => b[1].length - a[1].length);
        const most = parts.some(([, value]) => leadsOn(value)) ? 600 : 200;
        const isFile = /[.][a-z0-9]{2,5}$/i.test(url.pathname) && !/[.]([a-z]?html?|php|aspx?|jsp|cgi)$/i.test(url.pathname);
        if (url.href.length > most && !isFile && !parts.some(([key]) => NEEDED.test(key))) {
          // Whole parameters go, the longest first, but never the address that the link leads on to.
          for (const [key, value] of parts) if (leadsOn(value)) url.searchParams.set(key, wholeLink(value));
          for (const [key, value] of parts) { if (url.href.length <= 200 || value.length < 24) break; if (!leadsOn(value)) url.searchParams.delete(key); }
        }
        return /^[/](?![/])/.test(href) ? url.pathname + url.search + url.hash : url.href;
      } catch (e) { return href; }
    };
    let root = null;
    if (selector) {
      try { root = document.querySelector(selector); } catch (e) { return { success: false, error: 'Invalid selector: ' + selector }; }
      if (!root) return { success: false, reason: 'no_match', error: 'No element matches selector: ' + selector };
    } else {
      root = document.querySelector('main,[role="main"],article') || document.body;
      if (root !== document.body && document.body) {
        const mainLen = ((root.innerText || '').length) || 0;
        const bodyLen = ((document.body.innerText || '').length) || 1;
        if (mainLen < bodyLen * 0.25) root = document.body;
      }
    }
    if (!root) return { success: false, error: 'Page has no readable body yet.' };
    const FENCE = String.fromCharCode(96, 96, 96);
    const SKIP = selector ? 'script,style,noscript,template,svg' : 'script,style,noscript,template,svg,nav,header,footer,aside';
    const READ_RADIUS = 4000;
    const start = Math.max(0, Number(offset || 0));
    const budget = Number(maxChars || 6000);
    const want = start + budget + 2000 + (anchor ? READ_RADIUS : 0);
    const parts = [];
    let len = 0;
    let nodes = 0;
    // Set when the walk stops at the budget, so the reply can say "at least".
    let stopped = false;
    const push = (s) => { if (s) { parts.push(s); len += s.length; } };
    const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
    const hidden = (el) => {
      try {
        if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') {
          // Screen readers skip it, people do not: a price is often painted
          // here and spoken elsewhere. Kept unless it is an icon or repeats
          // the spoken copy beside it.
          const words = tauLetters(tauWords(el.innerText || ''));
          if (!words) return true;
          const r = el.getBoundingClientRect();
          if (r.width < 3 || r.height < 5) return true;
          if (words.length < 3 && !/\\p{N}/u.test(words)) return true;
          let beside = '';
          const parent = el.parentElement;
          if (parent) for (const other of parent.children) if (other !== el && other.getAttribute('aria-hidden') !== 'true') beside += ' ' + (other.textContent || '');
          if (parent && parent.getAttribute('aria-label')) beside += ' ' + parent.getAttribute('aria-label');
          if (beside && tauLetters(tauWords(beside)).indexOf(words) >= 0) return true;
          return false;
        }
        if (el.getClientRects().length > 0 || el.tagName === 'HTML' || el.tagName === 'BODY') return false;
        // display:contents draws no box of its own while its children still
        // render; every <slot> works this way.
        const view = el.ownerDocument && el.ownerDocument.defaultView;
        const style = view && view.getComputedStyle ? view.getComputedStyle(el) : null;
        return !(style && style.display === 'contents');
      } catch (e) { return false; }
    };
    // Children in render order: a shadow root's content in place of its host's,
    // and whatever is slotted into a <slot> where the slot sits.
    const kids = (el) => {
      if (el.shadowRoot) return el.shadowRoot.childNodes;
      if (el.tagName === 'SLOT' && typeof el.assignedNodes === 'function') {
        const assigned = el.assignedNodes({ flatten: true });
        if (assigned.length) return assigned;
      }
      return el.childNodes;
    };
    const BLOCKS = { DIV:1, SECTION:1, ARTICLE:1, MAIN:1, ASIDE:1, HEADER:1, FOOTER:1, UL:1, OL:1, TABLE:1, TBODY:1, THEAD:1, FIGURE:1, FIELDSET:1, DETAILS:1, DL:1, DT:1, DD:1, NAV:1, FORM:1, P:1, LI:1, PRE:1, BLOCKQUOTE:1, HR:1, H1:1, H2:1, H3:1, H4:1, H5:1, H6:1 };
    const inlineNode = (node) => {
      if (node.nodeType === 3) return String(node.textContent || '').replace(/\\s+/g, ' ');
      if (node.nodeType !== 1) return '';
      const t = node.tagName;
      if (node.matches && node.matches(SKIP)) return '';
      if (hidden(node)) return '';
      if (t === 'BR') return '\\n';
      if (t === 'IMG') { const alt = clean(node.getAttribute('alt')); return alt ? '[image: ' + alt + ']' : ''; }
      if (t === 'A') {
        const label = clean(inline(node));
        let href = '';
        try { href = String(node.href || ''); } catch (e) {}
        if (!label || !/^https?:/.test(href) || href === label) return label;
        // The same target twice in one card (picture, title, price) is given once.
        const short = wholeLink(href);
        if (seenLinks.has(short)) return label;
        seenLinks.add(short);
        return '[' + label + '](' + short + ')';
      }
      return inline(node);
    };
    // Boxes side by side read as separate words, also without a space in the
    // page's source: "4.5" and "(1,204)" are two facts, not "4.5(1,204)".
    const boxed = (node) => {
      if (node.nodeType !== 1 || node.tagName === 'BR') return false;
      try {
        const style = getComputedStyle(node);
        return !/^(inline|contents|)$/.test(style.display) || parseFloat(style.marginLeft) > 2 || parseFloat(style.marginRight) > 2;
      } catch (e) { return false; }
    };
    const word = (node) => {
      const piece = inlineNode(node);
      return piece && boxed(node) ? ' ' + piece + ' ' : piece;
    };
    const inline = (el) => {
      let out = '';
      for (const node of kids(el)) out += word(node);
      return out;
    };
    const serialize = (el, depth) => {
      if (len >= want || nodes++ > 20000) { stopped = true; return; }
      if (depth > 40) return;
      if (el.nodeType !== 1) return;
      if (el.matches && el.matches(SKIP) && el !== root) return;
      if (el !== root && hidden(el)) return;
      const t = el.tagName;
      const h = { H1:1, H2:2, H3:3, H4:4, H5:5, H6:6 }[t];
      if (h) { push('\\n\\n' + '#'.repeat(h) + ' ' + clean(inline(el)) + '\\n'); return; }
      if (t === 'LI' || t === 'DT' || t === 'DD') {
        // Own text from non-list children only; nested lists serialize after,
        // so items are not duplicated through inline() recursion.
        let liBuf = '';
        const sublists = [];
        for (const node of kids(el)) {
          if (node.nodeType === 1 && (node.tagName === 'UL' || node.tagName === 'OL')) { sublists.push(node); continue; }
          liBuf += inlineNode(node);
        }
        const s = clean(liBuf);
        if (s) push('\\n- ' + s);
        for (const sub of sublists) serialize(sub, depth + 1);
        return;
      }
      if (t === 'BLOCKQUOTE') { const s = clean(inline(el)); if (s) push('\\n> ' + s + '\\n'); return; }
      if (t === 'PRE') { const s = String(el.innerText || '').trim(); if (s) push('\\n' + FENCE + '\\n' + s.slice(0, 3000) + '\\n' + FENCE + '\\n'); return; }
      if (t === 'HR') { push('\\n---\\n'); return; }
      if (t === 'IMG') { const alt = clean(el.getAttribute('alt')); if (alt) push('\\n[image: ' + alt + ']\\n'); return; }
      if (t === 'TABLE') {
        const rows = el.querySelectorAll('tr');
        for (const row of rows) {
          if (len >= want) { stopped = true; break; }
          const cells = Array.from(row.querySelectorAll('th,td')).map(c => clean(inline(c)));
          if (cells.some(Boolean)) push('\\n| ' + cells.join(' | ') + ' |');
        }
        push('\\n');
        return;
      }
      // Generic container (P, DIV, SECTION, ...): mixed content — direct text
      // and inline children accumulate into a paragraph; block children flush
      // it and recurse, so neither side of the mix is lost.
      let buf = '';
      const flush = () => { const s = clean(buf); buf = ''; if (s) push('\\n' + s + '\\n'); };
      for (const node of kids(el)) {
        if (len >= want) { stopped = true; break; }
        if (node.nodeType === 3) { buf += String(node.textContent || '').replace(/\\s+/g, ' '); continue; }
        if (node.nodeType !== 1) continue;
        if (node.matches && node.matches(SKIP)) continue;
        if (hidden(node)) continue;
        // A shadow host or a slot is read as a block, so the structure inside
        // a web component (headings, paragraphs, lists) survives.
        if (BLOCKS[node.tagName] || node.shadowRoot || node.tagName === 'SLOT') { flush(); serialize(node, depth + 1); }
        else buf += word(node);
      }
      flush();
    };
    serialize(root, 0);
    const text = parts.join('').replace(/\\n{3,}/g, '\\n\\n').trim();
    const total = text.length;
    let from = Math.min(start, total);
    let shift = 0;
    if (anchor) {
      const found = this.findAnchor(text, start, String(anchor), READ_RADIUS);
      // The text already read is gone: the page was rewritten in between, and
      // two versions must not be stitched into one.
      if (found < 0) return { success: true, stale: true, url: location.href, title: document.title, total, complete: !stopped };
      shift = found - start;
      from = found;
    }
    const end = this.readCut(text, from, budget);
    return { success: true, url: location.href, title: document.title, content: text.slice(from, end), total, complete: !stopped, offset: from, shift: shift || undefined };
  }
});
`;

/**
 * Anti-detection script, injected via Page.addScriptToEvaluateOnNewDocument so
 * it runs before any page JS on every navigation. Ported and trimmed from Bah
 * browser's STEALTH_SCRIPT. This is why an Electron-embedded browser (or a
 * stealthed Playwright) sails past Google's "unusual traffic" wall while a
 * bare CDP-driven Chrome gets flagged: a remote-debugged Chrome leaks
 * navigator.webdriver, an empty plugin/mediaDevice list, a missing
 * window.chrome, and headless screen/outerWindow zeros — all cheap bot tells.
 * We mask the high-signal ones. `chromeMajor` keeps the spoofed userAgentData
 * brands consistent with the real User-Agent string.
 */
/** Platform identity the spoofs must agree on. */
export interface StealthPlatform {
  /** `navigator.platform` (via Emulation.setUserAgentOverride). */
  navigator: string;
  /** `navigator.userAgentData.platform`. */
  uaData: string;
  /** `platformVersion` from getHighEntropyValues. */
  version: string;
  /** `architecture` from getHighEntropyValues. */
  architecture: string;
  /** `bitness` from getHighEntropyValues. */
  bitness: string;
}

/**
 * Derives the platform identity from the browser's own User-Agent, falling
 * back to the host.
 *
 * This used to be hardcoded to Windows. On a Mac or a Linux box that made the
 * spoof *worse* than no spoof: the UA header said "Macintosh" while
 * navigator.platform said "Win32" and userAgentData said "Windows" — a
 * contradiction no real browser produces, and one of the cheapest checks an
 * anti-bot script can run.
 */
export function stealthPlatformFromUserAgent(
  userAgent?: string,
  hostPlatform: NodeJS.Platform = process.platform,
  hostArch: string = process.arch,
): StealthPlatform {
  const architecture = /^arm/i.test(hostArch) ? "arm" : "x86";
  const bitness = /64/.test(hostArch) ? "64" : "32";
  const ua = userAgent ?? "";
  const isMac = /Mac OS X|Macintosh/i.test(ua) || (!ua && hostPlatform === "darwin");
  const isWindows = /Windows NT/i.test(ua) || (!ua && hostPlatform === "win32");
  if (isMac) {
    const raw = ua.match(/Mac OS X ([0-9_.]+)/)?.[1] ?? "10_15_7";
    return {
      navigator: "MacIntel",
      uaData: "macOS",
      version: raw.replace(/_/g, "."),
      architecture,
      bitness,
    };
  }
  if (isWindows) {
    const nt = ua.match(/Windows NT ([0-9.]+)/)?.[1] ?? "10.0";
    return {
      navigator: "Win32",
      uaData: "Windows",
      // Chrome reports the platform version, not the NT version, and pads it
      // to three parts.
      version: `${nt.split(".")[0] ?? "10"}.0.0`,
      architecture,
      bitness,
    };
  }
  return {
    navigator: hostArch === "arm64" ? "Linux aarch64" : "Linux x86_64",
    uaData: "Linux",
    version: "",
    architecture,
    bitness,
  };
}

export function buildStealthScript(
  chromeMajor: number,
  platform: StealthPlatform = stealthPlatformFromUserAgent(),
): string {
  const major =
    Number.isInteger(chromeMajor) && chromeMajor > 0 ? chromeMajor : 131;
  return `
(function(){
  try {
    Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => undefined, configurable: true });
    Object.defineProperty(navigator, 'plugins', {
      get: () => {
        const arr = [
          { name: 'PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
          { name: 'Chrome PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
          { name: 'Chromium PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
        ];
        Object.defineProperty(arr, 'item', { value: (i) => arr[i], enumerable: false });
        Object.defineProperty(arr, 'namedItem', { value: (n) => arr.find(p => p.name === n), enumerable: false });
        return arr;
      },
      configurable: true,
    });
    Object.defineProperty(navigator, 'userAgentData', {
      get: () => ({
        brands: [
          { brand: 'Google Chrome', version: '${major}' },
          { brand: 'Not;A=Brand', version: '8' },
          { brand: 'Chromium', version: '${major}' }
        ],
        mobile: false,
        platform: '${platform.uaData}',
        getHighEntropyValues: () => Promise.resolve({ platform: '${platform.uaData}', platformVersion: '${platform.version}', architecture: '${platform.architecture}', bitness: '${platform.bitness}', model: '', uaFullVersion: '${major}.0.0.0' }),
      }),
      configurable: true
    });
    Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'], configurable: true });
    if (!window.chrome) window.chrome = {};
    if (!window.chrome.runtime) window.chrome.runtime = {
      OnInstalledReason: { CHROME_UPDATE: 'chrome_update', INSTALL: 'install', UPDATE: 'update' },
      PlatformOs: { ANDROID: 'android', CROS: 'cros', LINUX: 'linux', MAC: 'mac', WIN: 'win' },
    };
    if (!window.chrome.csi) window.chrome.csi = function() { return { onloadT: Date.now(), pageT: 1, startE: Date.now() - 1000, tran: 15 }; };
    if (!window.chrome.loadTimes) window.chrome.loadTimes = function() { return { commitLoadTime: Date.now()/1000, finishDocumentLoadTime: Date.now()/1000, finishLoadTime: Date.now()/1000, firstPaintTime: Date.now()/1000, navigationType: 'Other', requestTime: Date.now()/1000-1, startLoadTime: Date.now()/1000, wasFetchedViaSpdy: true, wasNpnNegotiated: true, npnNegotiatedProtocol: 'h2', wasAlternateProtocolAvailable: false, connectionInfo: 'h2' }; };
    if (!window.chrome.app) window.chrome.app = { isInstalled: false, InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' }, RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' } };
    const origQuery = navigator.permissions && navigator.permissions.query;
    if (origQuery) {
      navigator.permissions.query = (params) => params && params.name === 'notifications'
        ? Promise.resolve({ state: Notification.permission, onchange: null })
        : origQuery.call(navigator.permissions, params);
    }
    try {
      const gp = WebGLRenderingContext.prototype.getParameter;
      WebGLRenderingContext.prototype.getParameter = function(p) {
        if (p === 37445) return 'Intel Inc.';
        if (p === 37446) return 'Intel(R) Iris(TM) Graphics 6100';
        return gp.call(this, p);
      };
      if (window.WebGL2RenderingContext) {
        const gp2 = WebGL2RenderingContext.prototype.getParameter;
        WebGL2RenderingContext.prototype.getParameter = function(p) {
          if (p === 37445) return 'Intel Inc.';
          if (p === 37446) return 'Intel(R) Iris(TM) Graphics 6100';
          return gp2.call(this, p);
        };
      }
    } catch(e) {}
    Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 8, configurable: true });
    Object.defineProperty(navigator, 'deviceMemory', { get: () => 8, configurable: true });
    delete window.cdc_adoQpoasnfa76pfcZLmcfl_Array;
    delete window.cdc_adoQpoasnfa76pfcZLmcfl_Promise;
    delete window.cdc_adoQpoasnfa76pfcZLmcfl_Symbol;
    if (window.Notification) { try { Object.defineProperty(Notification, 'permission', { get: () => 'default', configurable: true }); } catch(e) {} }
    try {
      if (window.outerWidth === 0) Object.defineProperty(window, 'outerWidth', { get: () => window.innerWidth, configurable: true });
      if (window.outerHeight === 0) Object.defineProperty(window, 'outerHeight', { get: () => window.innerHeight + 80, configurable: true });
      if (screen.width === 0) Object.defineProperty(screen, 'width', { get: () => 1920, configurable: true });
      if (screen.height === 0) Object.defineProperty(screen, 'height', { get: () => 1080, configurable: true });
    } catch(e) {}
    if (navigator.mediaDevices && navigator.mediaDevices.enumerateDevices) {
      const orig = navigator.mediaDevices.enumerateDevices.bind(navigator.mediaDevices);
      navigator.mediaDevices.enumerateDevices = async () => {
        const list = await orig();
        if (list.length === 0) return [
          { kind: 'audioinput', deviceId: 'default', groupId: '1', label: '' },
          { kind: 'videoinput', deviceId: 'default', groupId: '2', label: '' },
          { kind: 'audiooutput', deviceId: 'default', groupId: '1', label: '' },
        ];
        return list;
      };
    }
    if (!navigator.getBattery) {
      navigator.getBattery = () => Promise.resolve({ charging: true, chargingTime: 0, dischargingTime: Infinity, level: 1, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true });
    }
  } catch(e) {}
})()
`;
}

const TEXT_CAP = 70;

function capText(value: string | undefined): string | undefined {
  if (!value) return value;
  const t = value.replace(/\s+/g, " ").trim();
  return t.length > TEXT_CAP ? `${t.slice(0, TEXT_CAP - 1)}…` : t;
}

/**
 * Token-economy pruning for huge pages (ported from Bah's "payload razor"):
 * (1) cap per-element text/aria; (2) merge parent/child duplicates that share
 * the same label at the same exact center point; (3) collapse runs of 6+
 * consecutive same-signature elements into 3 representatives, marking the
 * third with repeatNote = how many were omitted. Ref ids are preserved (the
 * in-page registry keeps every element), so pruned output has id gaps.
 */
export function prunePayloadElements(
  elements: InteractiveElement[],
): InteractiveElement[] {
  for (const e of elements) {
    e.text = capText(e.text) ?? "";
    if (e.aria) e.aria = capText(e.aria);
  }

  // Positional parent/child duplicate: same label at the same exact center.
  // Exact position (not a grid) so adjacent, distinct list items never merge.
  const seen = new Set<string>();
  const dedup: InteractiveElement[] = [];
  for (const e of elements) {
    const t = (e.text || "").toLowerCase();
    const posKey = `${t}|${e.x}|${e.y}`;
    if (t && seen.has(posKey)) continue;
    seen.add(posKey);
    dedup.push(e);
  }

  // A picked element never folds into a run: the user pointed at that one.
  const sig = (e: InteractiveElement) =>
    `${e.tag}|${e.role || ""}|${(e.text || e.icon || (e.tag === "a" && e.href) || "").toLowerCase()}|${e.row ?? ""}${e.picked ? "|picked" : ""}`;
  const out: InteractiveElement[] = [];
  for (let i = 0; i < dedup.length; ) {
    let j = i + 1;
    while (j < dedup.length && sig(dedup[j]!) === sig(dedup[i]!)) j++;
    const run = j - i;
    if (run >= 6) {
      out.push(dedup[i]!, dedup[i + 1]!);
      dedup[i + 2]!.repeatNote = run - 3;
      out.push(dedup[i + 2]!);
    } else {
      for (let k = i; k < j; k++) out.push(dedup[k]!);
    }
    i = j;
  }
  return out;
}

/** A page with fewer controls than this has not much else to show. */
const SMALL_PAGE = 15;

/**
 * Detects pages where the agent should stop and ask the user to intervene
 * (CAPTCHA / verification walls, login walls). Ported from Bah's
 * agent-login-policy heuristics, trimmed to the high-confidence signals.
 */
export function detectBlocker(
  observation: ObservedState,
): { kind: "captcha" | "login"; hint: string } | null {
  const page = [
    observation.title,
    observation.text_sample,
    observation.interactive_elements
      .map((e) => `${e.text || ""} ${e.aria || ""} ${e.placeholder || ""}`)
      .join(" "),
  ]
    .join(" ")
    .toLowerCase();

  const CAPTCHA =
    /\b(captcha|recaptcha|hcaptcha|not\s*a\s*robot|verify(?:ing)?\s*you\s*are\s*human|confirm\s*you\s*are\s*(?:a\s*)?human|prove\s*you'?re\s*human|verify\s*you'?re\s*human|checking\s*your\s*browser|are\s*you\s*a\s*robot|unusual\s*traffic|security\s*check)\b/i;
  if (observation.humanCheck && observation.interactive_elements.length >= SMALL_PAGE) {
    return {
      kind: "captcha",
      hint: "A human check (captcha) is on this page. Only the user can pass it: when the task needs it, ask them to do it in the browser window.",
    };
  }
  // On a page with much else, these words are its subject or the small print
  // under a form, not a wall.
  if (observation.humanCheck || (observation.interactive_elements.length < SMALL_PAGE && CAPTCHA.test(page.replace(/protected\s+by\s+\w*captcha/g, " ")))) {
    return {
      kind: "captcha",
      hint: "This page is showing a human-verification challenge. Ask the user to solve it manually in the browser window, then continue.",
    };
  }

  const LOGIN_BLOCK =
    /\b(log\s*in\s*to\s*continue|sign\s*in\s*required|login\s*required|please\s*sign\s*in|you\s*must\s*be\s*logged\s*in|sign\s*in\s*to\s*continue)\b/i;
  if (LOGIN_BLOCK.test(page)) {
    return {
      kind: "login",
      hint: "This page requires signing in. Do not enter credentials yourself; ask the user to log in manually in the browser window, then continue.",
    };
  }
  return null;
}
