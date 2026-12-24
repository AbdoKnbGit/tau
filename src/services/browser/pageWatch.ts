/**
 * Watches a page for what one action sets off.
 *
 * A fixed wait is always wrong: too long on a page that is done, too short on
 * one that is not. This keeps a small record inside the page instead: when it
 * last changed, which areas change on their own (a live feed, a clock), which
 * lines of text are new, and whether a click arrived where it was aimed. The
 * session reads that record to decide when to go on and whether to try again.
 */

/**
 * Installed once per document. `mark` says "an action begins now" and `rest`
 * says it is over. Only changes seen while no action runs can make an area
 * "busy", so pressing the same button many times never looks like a live feed.
 */
export const PAGE_WATCH_JS = `
  var tauWatch = window.__tauWatch;
  if (!tauWatch || tauWatch.doc !== document) {
    tauWatch = window.__tauWatch = { doc: document, last: performance.now(), seen: 0, at: 0, acting: true, idle: 0, restedAt: 0, areas: new Map(), busy: new Set(), films: new WeakMap(), filmCount: 0, roots: new Set(), heard: [], invalid: [], aim: null, pressed: null, held: null, looks: new Map(), windows: new WeakSet(), lines: null };
    tauWatch.clock = function (now) { return tauWatch.idle + (tauWatch.acting ? 0 : now - tauWatch.restedAt); };
    tauWatch.isBusy = function (node) {
      for (var p = node, i = 0; p && i < 14; p = p.parentNode || p.host, i++) if (tauWatch.busy.has(p)) return true;
      return false;
    };
    tauWatch.saw = function (records) {
      var now = performance.now(), counts = false, done = new Set();
      for (var i = 0; i < records.length; i++) {
        var area = records[i].target;
        if (area.nodeType === 3) area = area.parentNode;
        if (!area || done.has(area)) continue;
        done.add(area);
        if (!tauWatch.acting) {
          var times = tauWatch.areas.get(area), at = tauWatch.clock(now);
          if (!times) tauWatch.areas.set(area, times = []);
          if (!times.length || at - times[times.length - 1] > 60) times.push(at);
          if (times.length > 6) times.shift();
        }
        if (!counts && !tauWatch.isBusy(area)) counts = true;
      }
      if (tauWatch.areas.size > 4000) tauWatch.areas.clear();
      if (counts) tauWatch.last = tauWatch.seen = now;
    };
    tauWatch.mark = function () {
      var now = performance.now(), at = tauWatch.clock(now);
      if (!tauWatch.acting) { tauWatch.idle = at; tauWatch.acting = true; }
      tauWatch.at = tauWatch.last = now;
      tauWatch.pressed = tauWatch.grip = tauWatch.held = null;
      if (window.__tauPageState) window.__tauPageState.sure = null;
      tauWatch.invalid = [];
      tauWatch.busy = new Set();
      tauWatch.looks.clear();
      tauWatch.looker.observe(document, tauWatch.lookKinds);
      tauWatch.roots.forEach(function (root) {
        if (tauWatch.live(root)) tauWatch.looker.observe(root, tauWatch.lookKinds);
        else tauWatch.roots.delete(root);
      });
      // Three changes in the last four quiet seconds: this area moves by itself.
      tauWatch.areas.forEach(function (times, area) {
        if (!area.isConnected) tauWatch.areas.delete(area);
        else if (times.filter(function (t) { return at - t < 4000; }).length >= 3) tauWatch.busy.add(area);
      });
    };
    tauWatch.rest = function () {
      if (tauWatch.acting) { tauWatch.acting = false; tauWatch.restedAt = performance.now(); }
      tauWatch.looker.disconnect();
      tauWatch.looks.clear();
    };
    // A dark page, a chosen size, a red heart, the next picture: nothing says so
    // but the look. What changed is kept with what it was when the press went down.
    tauWatch.sawLooks = function (records) {
      records.forEach(function (one) {
        var was = tauWatch.looks.get(one.target);
        if (!was) {
          if (tauWatch.looks.size >= 500 && !tauWatch.near(one.target)) return;
          tauWatch.looks.set(one.target, was = Object.create(null));
        }
        if (!(one.attributeName in was)) was[one.attributeName] = one.oldValue || '';
      });
    };
    tauWatch.near = function (el) {
      return /^(HTML|BODY)$/.test(el.tagName) || (!!tauWatch.held && (el.contains(tauWatch.held) || tauWatch.held.contains(el)));
    };
    // Frameworks draw a new icon in the place of the old one.
    tauWatch.icon = function () {
      return Array.prototype.slice.call(tauWatch.held.querySelectorAll('svg,i'), 0, 6).map(function (one) { return one.outerHTML.slice(0, 4000); }).join('');
    };
    // From here on it counts: what the mouse did on its way is no answer to the press.
    // The whole of what a person presses there: the button around its icon, the row around its words.
    tauWatch.whole = function (el) {
      var whole = el.closest && el.closest('button,a,label,li,td,summary,[role],[onclick],[tabindex]'), box = whole && whole.getBoundingClientRect();
      return box && box.width * box.height < innerWidth * innerHeight / 4 ? whole : el;
    };
    tauWatch.goesDown = function (el) {
      var whole = tauWatch.whole(el);
      if (tauWatch.acting) ((window.__tauPageState || {}).looks || []).forEach(function (look) { look.touched.add(whole); });
      if (tauWatch.held) return;
      tauWatch.looker.takeRecords();
      tauWatch.looks.clear();
      tauWatch.held = whole;
      try { tauWatch.drawn = tauWatch.icon(); } catch (e) { tauWatch.drawn = undefined; }
    };
    // In a few words what looks different now, or nothing.
    tauWatch.looked = function () {
      tauWatch.sawLooks(tauWatch.looker.takeRecords());
      var found = [];
      // What pointing, focus and pictures that load leave behind is no answer either.
      var idle = /focus|hover|ripple|mouse|touch|pointer|cursor|pristine|dirty|anim|transition|outline|will-change/i, passing = /lazy|load|scroll|stuck|sticky|fixed|view|seen|reveal/i;
      var readable = function (word) { return word.length < 32 && /[aeiouy]/i.test(word) && /^[a-z]+([-_:][a-z]+)*([-_][0-9]{1,3})?$/i.test(word); };
      tauWatch.looks.forEach(function (was, el) {
        var sheet = /^(LINK|STYLE)$/.test(el.tagName), near = tauWatch.near(el);
        if (!el.isConnected || tauWatch.isBusy(el) || !(sheet || tauWatch.shown(el))) return;
        if (!near && !sheet && tauWatch.rank(el) === 2) return;
        var place = sheet ? 'style sheet' : /^(HTML|BODY)$/.test(el.tagName) ? 'page' : near ? '' : el.tagName.toLowerCase();
        for (var name in was) {
          var old = was[name], now = el.getAttribute(name) || '', words = '', counts = false;
          var split = function (text) { return text.split(name === 'class' ? /\\s+/ : /\\s*;\\s*/).filter(function (one) { return one && !idle.test(one) && (near || !passing.test(one)); }); };
          if (old === now || idle.test(name)) continue;
          if (name === 'class' || name === 'style') {
            var before = split(old), after = split(now);
            var more = after.filter(function (one) { return before.indexOf(one) < 0; }), less = before.filter(function (one) { return after.indexOf(one) < 0; });
            counts = more.length + less.length > 0;
            if (name === 'style') words = (more[0] || (less[0] ? 'no ' + less[0] : '')).slice(0, 60);
            else words = more.filter(readable).slice(0, 2).map(function (one) { return '+' + one; }).concat(less.filter(readable).slice(0, 1).map(function (one) { return '-' + one; })).join(' ');
          } else if (/^(src|srcset|poster|href|xlink:href)$/.test(name)) {
            // The first real picture in an empty place has only been loaded.
            counts = name.indexOf('href') < 0 ? !!old && !/^data:/.test(old) : sheet || /^(use|image)$/i.test(el.tagName);
            words = '\u2192 ' + now.split(/[?,\\s]/)[0].split('/').pop().slice(-40);
          } else if (/^(data|aria)-/.test(name)) {
            // Words that a page gives its own state, no numbers and no names of other elements.
            counts = /^[a-z][a-z -]{0,23}$/i.test(now || old) && !idle.test(now) && (near || !passing.test(name + now)) && !/^aria-(hidden|live|label|describedby|labelledby|controls|owns|activedescendant|details)$/.test(name);
            words = name.replace(/^(data|aria)-/, '') + ': ' + (now || 'none');
          } else if (/^(fill|stroke|color|bgcolor|opacity|hidden|d|points|transform|x|y|r|cx|cy|width|height|viewBox)$/.test(name)) {
            counts = true;
            words = name.length > 2 && now.length < 24 ? name + ': ' + (now || 'none') : '';
          }
          if (counts) found.push({ rank: near ? (place ? 1 : 0) : 2, words: words && (place + ' ' + words).trim() });
        }
      });
      if (!found.length && tauWatch.held && tauWatch.held.isConnected && tauWatch.drawn !== undefined && tauWatch.drawn !== tauWatch.icon()) found.push({ rank: 0, words: 'its icon' });
      if (!found.length) return undefined;
      found.sort(function (a, b) { return a.rank - b.rank; });
      var told = found.filter(function (one, i) { return one.words && one.rank === found[0].rank && found.findIndex(function (other) { return other.words === one.words; }) === i; });
      return told.slice(0, 2).map(function (one) { return one.words; }).join(', ');
    };
    tauWatch.hear = function (e) {
      if (!e.isTrusted || !tauWatch.aim) return;
      var path = e.composedPath ? e.composedPath() : [e.target];
      if (e.type === 'pointerdown') tauWatch.goesDown(path[0]);
      tauWatch.heard.push({ type: e.type, hit: path[0], on: path.indexOf(tauWatch.aim) >= 0, e: e });
    };
    // The browser's own menu lies outside the page and would only stay in the way.
    tauWatch.noMenu = function (win) { win.addEventListener('contextmenu', function (e) { if (tauWatch.acting && !e.defaultPrevented) e.preventDefault(); }); };
    // Listens in the window the target lives in, before the page's own code.
    tauWatch.expect = function (el) {
      var win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      if (!tauWatch.windows.has(win)) {
        tauWatch.windows.add(win);
        if (win !== window) tauWatch.noMenu(win);
        ['pointerdown', 'mousedown', 'click', 'auxclick', 'contextmenu'].forEach(function (type) { win.addEventListener(type, tauWatch.hear, true); });
      }
      tauWatch.aim = tauWatch.pressed = tauWatch.touched = el;
      tauWatch.heard = [];
    };
    // The browser keeps a form with a missing or wrong field from being sent.
    // Its reason stands in a bubble that is no part of the page.
    tauWatch.keepsBack = function (e) {
      if (tauWatch.acting && tauWatch.invalid.length < 50) tauWatch.invalid.push({ event: e, field: e.target });
    };
    tauWatch.live = function (root) { return root.host ? root.host.isConnected : !!root.defaultView; };
    // Web components and frames of the same site are trees of their own, which
    // neither the observer nor the page's text reaches by itself.
    tauWatch.join = function (root) {
      if (!root || tauWatch.roots.has(root) || tauWatch.roots.size >= 400) return;
      try { tauWatch.observer.observe(root, tauWatch.kinds); if (tauWatch.acting) tauWatch.looker.observe(root, tauWatch.lookKinds); tauWatch.roots.add(root); root.addEventListener('invalid', tauWatch.keepsBack, true); } catch (e) {}
    };
    tauWatch.shown = function (el) {
      for (var i = 0; el && i < 6; i++) {
        if (!el.checkVisibility) return el.getClientRects().length > 0;
        if (el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return true;
        // Draws no box of its own, while what is inside it still shows.
        if (getComputedStyle(el).display !== 'contents') return false;
        el = el.parentElement || (el.parentNode && el.parentNode.host);
      }
      return false;
    };
    // What a person can read now: all of it, and block by block without the
    // names of links and buttons, which the list of controls gives already.
    tauWatch.read = function () {
      var all = [], lines = [], blocks = [], count = 0, roots = [document.body];
      tauWatch.roots.forEach(function (root) { roots.push(root.host ? root : root.body); });
      roots.forEach(function (root) {
        if (!root) return;
        var frame = root.host || root === document.body ? null : root.ownerDocument.defaultView && root.ownerDocument.defaultView.frameElement;
        if (frame && !tauWatch.shown(frame)) return;
        var walker = document.createTreeWalker(root, 4), node, block = null;
        while (count < 20000 && (node = walker.nextNode())) {
          if (!/\\S/.test(node.data)) continue;
          var el = node.parentElement || (node.parentNode && node.parentNode.host);
          if (!el || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|OPTION)$/i.test(el.tagName) || !tauWatch.shown(el)) continue;
          if (tauWatch.busy.size && tauWatch.isBusy(el)) continue;
          count++;
          all.push(node.data);
          if (el.closest('a[href],button,select,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],[role=radio],[role=switch]')) continue;
          var own = el.closest('p,div,li,td,th,dd,dt,h1,h2,h3,h4,h5,h6,section,article,main,aside,header,footer,nav,form,fieldset,legend,label,blockquote,pre,figcaption,output,caption,dialog,[role=alert],[role=status]') || root;
          if (own === block) lines[lines.length - 1] += ' ' + node.data;
          else { lines.push(node.data); blocks.push(own); block = own; }
        }
      });
      return { text: all.join('\\n'), lines: lines, blocks: blocks };
    };
    // 0: in a layer in front of the page. 1: on screen. 2: somewhere else on the page.
    tauWatch.rank = function (el) {
      if (!el.getBoundingClientRect) return 1;
      var box = el.getBoundingClientRect(), win = el.ownerDocument.defaultView || window;
      if (box.width && (box.bottom <= 0 || box.top >= win.innerHeight || box.right <= 0 || box.left >= win.innerWidth)) return 2;
      for (var p = el, i = 0; p && i < 12; p = p.parentElement || (p.parentNode && p.parentNode.host), i++) {
        if (p.matches('dialog,[role=dialog],[role=alertdialog],[role=alert],[role=status],[aria-modal=true],[popover]') || getComputedStyle(p).position === 'fixed') return 0;
      }
      return 1;
    };
    try {
      tauWatch.kinds = { subtree: true, childList: true, characterData: true, attributes: true };
      tauWatch.observer = new MutationObserver(tauWatch.saw);
      tauWatch.observer.observe(document, tauWatch.kinds);
      tauWatch.lookKinds = { subtree: true, attributes: true, attributeOldValue: true };
      tauWatch.looker = new MutationObserver(tauWatch.sawLooks);
      tauWatch.noMenu(window);
      document.addEventListener('invalid', tauWatch.keepsBack, true);
      window.addEventListener('pointerdown', function (e) {
        if (!e.isTrusted) return;
        var el = tauWatch.pressed = tauWatch.touched = (e.composedPath && e.composedPath()[0]) || e.target;
        tauWatch.goesDown(el);
        // A map stays where it is, and what is in it moves.
        tauWatch.grip = [el].concat(Array.prototype.slice.call(el.children || [], 0, 8)).filter(function (one) { return one.getBoundingClientRect; }).map(function (one) { return { el: one, box: one.getBoundingClientRect(), x: scrollX, y: scrollY }; });
      }, true);
    } catch (e) {}
  }
`;

/** Addresses that the browser opens itself. */
const BROWSER_SCHEMES = /^(https?|file|about|blob|data|javascript|filesystem|view-source|devtools|chrome[a-z-]*|edge|brave|cid):/i;

/** Whether an address belongs to another program (`zoommtg:`, `mailto:`). */
export function leadsOut(url: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(url) && !BROWSER_SCHEMES.test(url);
}

/**
 * A page can ask for another program ("Open Zoom?"). The browser puts that
 * question to the person at the screen, and until it is answered the page hears
 * no press and no key. So only a press of that person leads there; what the page
 * wants by itself or after a press of the tool is held back and reported.
 */
export const PAGE_DOOR_JS = `(function () {
  var home = null, inBrowser = ${BROWSER_SCHEMES};
  // A program made of web pages (an editor, a chat) has addresses of its own kind.
  try { if (inBrowser.test(top.location.href)) home = top; } catch (e) {}
  if (!home || !window.navigation || window.__tauDoor) return;
  var door = window.__tauDoor = { asked: '', keys: 0 }, byHand = -1e9, frames = 0;
  function stops(url) {
    url = String(url);
    if (!/^[a-z][a-z0-9+.-]*:/i.test(url) || inBrowser.test(url) || performance.now() - byHand < 5000) return false;
    (home.__tauDoor || door).asked = url.slice(0, 200);
    return true;
  }
  ['pointerdown', 'keydown'].forEach(function (type) {
    addEventListener(type, function (e) {
      if (!e.isTrusted) return;
      byHand = !home.__tauWatch || home.__tauWatch.acting ? -1e9 : performance.now();
      if (type === 'keydown') door.keys++;
    }, true);
  });
  navigation.addEventListener('navigate', function (e) { if (stops(e.destination.url)) e.preventDefault(); });
  // A link that opens a tab of its own.
  addEventListener('click', function (e) {
    var link = !e.defaultPrevented && e.composedPath().find(function (el) { return el.matches && el.matches('a[href],area[href]'); });
    if (link && stops(link.href)) e.preventDefault();
  });
  // A hidden frame made for this. Only taking it out of the page ends what it began.
  new MutationObserver(function (records) {
    if (window.length === frames && !records.some(function (one) { return one.type === 'attributes' && one.target.tagName === 'IFRAME'; })) return;
    document.querySelectorAll('iframe[src]').forEach(function (frame) {
      if (!stops(frame.getAttribute('src'))) return;
      var parent = frame.parentNode, next = frame.nextSibling;
      frame.remove();
      frame.removeAttribute('src');
      parent.insertBefore(frame, next);
    });
    frames = window.length;
  }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['src'] });
})()`;

/**
 * Resolves once the page has been still for `quietMs`, or after `maxMs`. With
 * `answeredMs`, a page that has already reacted to the action only has to be
 * still for that long. Says "undrawn" when the browser drew nothing meanwhile.
 */
export function buildQuietScript(quietMs: number, maxMs: number, answeredMs = quietMs): string {
  return `(function () {
  ${PAGE_WATCH_JS}
  return new Promise(function (done) {
    var t0 = performance.now(), turns = 0, drawn = window !== top;
    requestAnimationFrame(function () { drawn = true; });
    (function tick() {
      var now = performance.now(), still = now - tauWatch.last >= (tauWatch.seen > tauWatch.at ? ${answeredMs} : ${quietMs});
      if (still || now - t0 >= ${maxMs}) return done(drawn || turns < 5 ? still : 'undrawn');
      turns++;
      setTimeout(tick, 16);
    })();
  });
})()`;
}

/** Resolves as soon as anything on the page changes, or after `maxMs`. Tells whether it did. */
export function buildStirScript(maxMs: number): string {
  return `new Promise(function (done) {
  var watch = window.__tauWatch, from = watch && watch.last, t0 = performance.now();
  (function tick() {
    var stirred = !!watch && watch.last !== from;
    if (stirred || performance.now() - t0 >= ${maxMs}) done(stirred);
    else setTimeout(tick, 16);
  })();
})`;
}

/** The action is over: what changes from now on, the page does by itself. */
export const REST_SCRIPT = "window.__tauWatch && window.__tauWatch.rest()";

/**
 * 2: something to read or press is on screen. 1: only a little is, which may
 * be a loading screen or a very small page. 0: nothing yet. `size` tells
 * whether the page is still being built.
 */
export const PAGE_CONTENT_SCRIPT = `(function () {
  var body = document.body, high = innerHeight;
  if (!body) return { content: 0, thin: true, bare: true, drawn: false, busy: false, done: false, parsing: true, size: document.getElementsByTagName('*').length || 1, controls: 0 };
  function inView(r) { return r.width > 3 && r.height > 3 && r.top < high && r.bottom > 0; }
  var pressed = 'a[href],button,input,select,textarea,[role=button],[role=link]', shown = 0, controls = body.querySelectorAll(pressed);
  for (var i = 0; i < controls.length && shown < 3; i++) if (inView(controls[i].getBoundingClientRect())) shown++;
  var text = shown < 3 ? (body.innerText || '').trim().length : 0;
  var content = shown >= 3 || text > 400 ? 2 : shown || text > 40 ? 1 : 0;
  // A few words may be a loading screen, but not on a page that has nothing to load more with.
  if (!content && text && document.readyState === 'complete' && !document.querySelector('script,iframe,frame,meta[http-equiv=refresh i]')) content = 1;
  // How many eighths of the window show anything: a header alone is not the page yet.
  var rows = {}, filled = 0, letters = 0;
  function mark(r) {
    for (var y = Math.max(0, r.top); inView(r) && y < Math.min(high, r.bottom); y += high / 16) {
      var row = Math.floor(y * 8 / high);
      if (!rows[row]) { rows[row] = 1; filled++; }
    }
  }
  function read(root, down, enough) {
    var walk = document.createTreeWalker(root, 4), range = document.createRange(), node;
    for (var n = 0; n < 3000 && (filled < 4 || letters < enough) && (node = walk.nextNode()); n++) {
      var own = node.parentElement, words = node.data.trim();
      if (!own || !words || (own.checkVisibility && !own.checkVisibility({ opacityProperty: true, visibilityProperty: true }))) continue;
      range.selectNodeContents(node);
      var line = place(range, down);
      if (inView(line)) letters += words.length;
      mark(line);
    }
  }
  function place(one, down) { var r = one.getBoundingClientRect(); return down ? { top: r.top + down, bottom: r.bottom + down, width: r.width, height: r.height } : r; }
  read(body, 0, 40);
  // A map or a sheet is painted first; most of the controls around it come later.
  var drawn = false, drawings = body.querySelectorAll('canvas');
  for (var d = 0; d < drawings.length && d < 50 && !drawn; d++) {
    var sheet = drawings[d].getBoundingClientRect();
    drawn = inView(sheet) && sheet.width * sheet.height > innerWidth * high / 2;
  }
  for (; drawn && i < controls.length; i++) if (inView(controls[i].getBoundingClientRect()) && ++shown >= 12) drawn = false;
  // A map, a game, a film or a single picture has no words.
  var media = filled < 4 || !content ? body.querySelectorAll('canvas,video,img,embed,object,iframe') : [];
  for (var j = 0; j < media.length && j < 200 && (filled < 4 || !content); j++) {
    var m = media[j], box = m.getBoundingClientRect();
    if (m.complete === false || m.naturalWidth === 0 || !inView(box)) continue;
    mark(box);
    if (!content && m.tagName !== 'IFRAME' && box.width * box.height > 20000) content = 1;
  }
  // Some pages keep all they have in web components, or in a frame of their own site that fills the window.
  var size = document.getElementsByTagName('*').length, count = controls.length, inside = [];
  function enter(from, down) {
    for (var all = from.querySelectorAll('*'), a = 0; a < all.length && inside.length < 500; a++) {
      var one = all[a], root = one.shadowRoot, top = down;
      if (!root && /^I?FRAME$/.test(one.tagName)) {
        var frame = place(one, down);
        try { root = frame.width * frame.height > innerWidth * high / 2 && one.contentDocument && one.contentDocument.body; } catch (e) {}
        top = frame.top;
      }
      if (root) { inside.push([root, top]); enter(root, top); }
    }
  }
  if (content < 2 || filled < 4 || letters < 40) enter(document, 0);
  for (var p = 0; p < inside.length; p++) {
    var root = inside[p][0], down = inside[p][1], more = root.querySelectorAll(pressed);
    size += root.querySelectorAll('*').length;
    count += more.length;
    for (var q = 0; q < more.length && shown < 3; q++) if (inView(place(more[q], down))) shown++;
    read(root, down, 401);
  }
  if (inside.length) content = Math.max(content, shown >= 3 || letters > 400 ? 2 : shown || letters > 40 ? 1 : 0);
  // Marks of a page that knows a part of it is still coming. Some never go away.
  var busy = false, waits = body.querySelectorAll('[aria-busy=true],[role=progressbar]:not([aria-valuenow])');
  for (var k = 0; k < waits.length && k < 50 && !busy; k++) busy = inView(waits[k].getBoundingClientRect());
  return { content: content, thin: filled < 4, bare: letters < 40, drawn: drawn, busy: busy, done: document.readyState === 'complete', parsing: document.readyState === 'loading', size: size, controls: count };
})()`;

/** What PAGE_CONTENT_SCRIPT found. */
export interface PageFill {
  /** 0 nothing, 1 a little, 2 enough to go on with. */
  content: number;
  /** Most of the window is still empty. */
  thin: boolean;
  /** Boxes and buttons, but hardly a word: an empty frame, while its code is still coming. */
  bare: boolean;
  /** A drawing fills most of the window, and there are only a few controls yet. */
  drawn: boolean;
  /** The page says itself that a part of it is still coming. */
  busy: boolean;
  done: boolean;
  parsing: boolean;
  size: number;
  controls: number;
}

/**
 * Where up to three of the words stand that the page shows by its own account.
 * Those far from the middle come first, because a loading screen has its sign
 * there. When only a few words lie on top, and nothing to press, the ones under
 * them are told. Words whose font is still coming are invisible for that reason
 * alone, and what lies under a picture, a film or a frame is hidden for good.
 */
export const SHOWN_WORDS_SCRIPT = `(function () {
  var walk = document.createTreeWalker(document.body, 4), range = document.createRange(), node, upper = [], under = [], letters = 0, button = false;
  for (var n = 0; n < 3000 && upper.length < 100 && (node = walk.nextNode()); n++) {
    var own = node.parentElement, words = node.data.trim();
    if (words.length < 2 || (own.checkVisibility && !own.checkVisibility({ opacityProperty: true, visibilityProperty: true }))) continue;
    range.selectNodeContents(node);
    var line = range.getClientRects()[0];
    if (!line || line.width < 12 || line.height < 6 || line.left < 0 || line.top < 0 || line.right > innerWidth || line.bottom > innerHeight) continue;
    var wide = Math.min(200, line.width), high = Math.min(24, line.height), middle = line.top + line.height / 2;
    var hit = document.elementFromPoint(line.left + wide / 2, middle), free = hit && (hit.contains(own) || own.contains(hit));
    if (free) {
      letters += words.length;
      button = button || !!own.closest('a[href],button,label,[role=button]');
    } else if (!hit || /^(canvas|video|img|iframe|embed|object)$/i.test(hit.tagName)) continue;
    try { if (words.length < 4 || !document.fonts.check(getComputedStyle(own).font)) continue; } catch (e) {}
    (free ? upper : under).push({ far: Math.abs(middle - innerHeight / 2), clip: {
      x: Math.ceil(scrollX + line.left), y: Math.ceil(scrollY + middle - high / 2), width: Math.floor(wide) - 1, height: Math.floor(high) - 1, scale: 1 / devicePixelRatio
    } });
  }
  return (letters < 40 && !button && under.length ? under : upper).sort(function (a, b) { return b.far - a.far; }).slice(0, 3).map(function (one) { return one.clip; });
})()`;

/** Where the pointer events of one click went. */
export interface ClickReceipt {
  /** The page received a press at all. */
  heard: boolean;
  /** It reached the intended element. */
  delivered: boolean;
  /** The page replaced the element between down and up, so no click came of it. */
  cut?: boolean;
  /** What received it instead. */
  landedOn?: string;
  /** That other thing is itself something to press. */
  landedOnControl?: boolean;
}

/** What moved when the page or a panel was asked to scroll. */
export interface ScrollReport {
  moved: number;
  at: number;
  max: number;
  /** Name of the panel, when it was not the page itself. */
  panel?: string;
  /** Centre of what was asked to move, for a real mouse wheel. */
  x: number;
  y: number;
}

/**
 * More methods for the in-page tools: aiming, delivery receipts, scrolling the
 * panel a person would scroll, and telling typed text from swallowed text.
 */
export const PAGE_AIM_JS = `
  frameTick() {
    return new Promise(done => { let over = false; const end = () => { if (!over) { over = true; done(); } }; try { requestAnimationFrame(end); } catch (e) {} setTimeout(end, 50); });
  },
  // Something sliding or growing into place is pressed once it stands still.
  async steady(el, frames = 1) {
    let last = '', still = 0;
    for (let i = 0; i < 40; i++) {
      const r = el.getBoundingClientRect();
      const now = [r.left, r.top, r.width, r.height].join();
      still = now === last ? still + 1 : 0;
      if (still >= frames) return;
      last = now;
      await this.frameTick();
    }
  },
  async prepareSteady(ref, text, nth) {
    let first = ref == null ? this.prepareText(text, nth) : this.prepareRef(ref);
    const el = window.__tauPageState.target;
    if (!first.success || !el) return first;
    await this.steady(el);
    if (!el.isConnected) {
      window.__tauPageState.lost = { id: Number(ref), el: el };
      return { success: false, reason: 'stale_ref', staleKind: 'detached', error: 'The element left the page while it was moving into place. Re-observe.' };
    }
    const again = this.prepareEl(el);
    if (again.success) {
      again.matches = first.matches; again.button = first.button; again.recovered = again.recovered || first.recovered; again.scrolled = again.scrolled || first.scrolled;
      // The browser itself puts the cursor into a text field.
      const state = this.readiness(), field = el.isContentEditable || el.matches('textarea,input:not([type=button]):not([type=submit]):not([type=image]):not([type=checkbox]):not([type=radio])');
      again.early = !state.alone && !field && (!state.done || state.age < 1500);
    }
    return again;
  },
  localPoint(el, x, y) {
    const at = tauPlaceOf(el);
    return { x: (x - at.x) / at.kx, y: (y - at.y) / at.ky };
  },
  // The last look before the press: is the target still under the pointer?
  aim(x, y) {
    const el = window.__tauPageState.target;
    window.__tauPageState.slipped = el;
    if (!el || !el.isConnected) return { on: false };
    const p = this.localPoint(el, x, y);
    const hit = this.hitScope(el).elementFromPoint(p.x, p.y);
    const inside = this.hitsItself(el, hit), sure = window.__tauPageState.sure;
    // The page can write its rows anew at any moment, also between aiming and pressing.
    if (sure && sure.el === el && this.meant(sure.ref, sure.basis).ref !== sure.to) return { on: false, moved: true };
    // A wrapper counts only when it already was the answer when aiming began.
    if (!inside && !(window.__tauPageState.viaWrapper && this.pointHitsTarget(el, hit, p.x, p.y))) return { on: false };
    window.__tauPageState.slipped = null;
    tauWatch.expect(inside ? el : hit);
    tauWatch.path = this.pathOf(null);
    return { on: true };
  },
  heard() {
    // No aim here means the press opened another page.
    const aim = tauWatch.aim, got = tauWatch.heard;
    if (!aim) return { heard: true, delivered: true };
    tauWatch.aim = null; tauWatch.heard = []; tauWatch.last = performance.now();
    if (!got.length) return { heard: false, delivered: false };
    const reached = got.filter(item => item.on);
    if (reached.length) {
      const cut = !aim.isConnected && !reached.some(item => /click|menu/.test(item.type));
      if (cut) window.__tauPageState.lost = { id: window.__tauRefState && window.__tauRefState.elementToId.get(aim), el: aim };
      return { heard: true, delivered: true, cut: cut };
    }
    const hit = got[0].hit && got[0].hit.nodeType === 1 ? got[0].hit : null;
    const control = hit && hit.closest ? hit.closest('a[href],button,input,select,textarea,label,summary,[role=button],[role=link],[role=menuitem],[role=tab],[role=option],[onclick]') : null;
    return { heard: true, delivered: false, landedOn: hit ? this.describeEl(control || hit).slice(0, 90) : 'the page', landedOnControl: !!control };
  },
  // The element of that ref, the one with the cursor, or the one that was prepared last.
  targetOf(ref) { return ref === 'cursor' ? this.deepActive() : ref == null ? window.__tauPageState.target : this.byRef(ref).el; },
  readiness(ref) {
    const nav = performance.getEntriesByType ? performance.getEntriesByType('navigation')[0] : null;
    const done = document.readyState === 'complete';
    return { alone: this.worksAlone(this.targetOf(ref)), done: done, age: done ? performance.now() - ((nav && nav.loadEventEnd) || 0) : 0 };
  },
  // Works without any page code: a real link, a field in a form, a submit button.
  worksAlone(el) {
    if (!el || !el.matches) return true;
    if (el.closest('summary,label') || el.matches('option,video,audio')) return true;
    if (el.matches('a[href]') && !/^(#|javascript:)/.test(el.getAttribute('href') || '')) return true;
    if (el.matches('button:not([type]),button[type=submit],input[type=submit]') && el.form) return true;
    return el.matches('input,textarea,select') && !el.matches('[role=combobox],[aria-autocomplete],[aria-haspopup],[aria-controls]') && !!el.form;
  },
  // Is this the element that went missing, built anew? For a press the words
  // around both must be the same as well: "Delete" may belong to another row now.
  isTwin(ref, was, strict) {
    const lost = window.__tauPageState.lost, el = this.byRef(ref).el;
    if (!lost || lost.id !== was || !el) return false;
    if (!strict) return true;
    const own = tauLetters(this.label(el)).length;
    const around = node => {
      for (let p = node.parentNode || node.host, i = 0; p && p.nodeType !== 9 && i < 6; p = p.parentNode || p.host, i++) {
        const words = tauLetters(p.textContent || '');
        if (words.length > own + 1) return words;
      }
      return '';
    };
    const before = around(lost.el);
    return before !== '' && before === around(el);
  },
  // The element and the boxes around it, without the page as a whole.
  pathOf(ref) {
    if (ref === 'pressed') return tauWatch.path || [];
    const out = [];
    for (let p = this.targetOf(ref); p; p = p.parentNode || p.host) if (p.host || (p.nodeType === 1 && !/^(BODY|HTML)$/.test(p.tagName))) out.push(p);
    return out;
  },
  // A field whose answers come a moment after typing: a search box, a picker.
  answersLate(el) {
    if (!el || !el.matches) return false;
    if (el.matches('[role=combobox],[aria-autocomplete]:not([aria-autocomplete=none]),[aria-haspopup=listbox],[aria-controls],[aria-owns],[list],[type=search]') || el.closest('[role=search],[role=combobox]')) return true;
    if (!el.matches('input')) return false;
    if (!/^(text|)$/.test(String(el.type || '').toLowerCase())) return false;
    const auto = el.getAttribute('autocomplete') || '';
    return !auto || auto === 'off' || auto === 'on';
  },
  // A list announced as open before its answers have arrived: 'empty', or
  // 'words' when it says something but offers nothing yet.
  listPending(el) {
    if (!el || !el.isConnected || el.getAttribute('aria-expanded') !== 'true') return false;
    const ids = (el.getAttribute('aria-controls') || el.getAttribute('aria-owns') || '').split(' ');
    const box = ids.map(id => id && el.ownerDocument.getElementById(id)).find(Boolean);
    if (!box) return false;
    for (const option of box.querySelectorAll('[role=option],[role=row],[role=treeitem],[role=menuitem],li,a,button')) { const r = option.getBoundingClientRect(); if (r.width > 4 && r.height > 4) return false; }
    return tauCollapse(box.innerText) ? 'words' : 'empty';
  },
  fieldOf(ref) { const el = ref == null ? this.deepActive() : this.byRef(ref).el; return this.editableTarget(el) || el; },
  // How far this can still move that way; 0 when a person could not move it.
  roomToScroll(el, axis, sign) {
    const max = axis === 'x' ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight;
    if (max < 2) return 0;
    const at = Math.abs(axis === 'x' ? el.scrollLeft : el.scrollTop);
    const room = sign < 0 ? at : max - at;
    if (room < 2) return 0;
    const doc = el.ownerDocument, view = doc.defaultView || window;
    const overflow = node => view.getComputedStyle(node)[axis === 'x' ? 'overflowX' : 'overflowY'];
    if (el === doc.scrollingElement || el === doc.documentElement) return [doc.documentElement, doc.body].some(node => node && /^(hidden|clip)$/.test(overflow(node))) ? 0 : room;
    return /^(auto|scroll|overlay)$/.test(overflow(el)) ? room : 0;
  },
  scrollerFor(start, axis, sign, wide) {
    for (let el = start, guard = 0; el && guard++ < 300; el = el.parentNode || el.host || (el.defaultView && el.defaultView !== window && el.defaultView.frameElement)) {
      if (el.nodeType === 9) { const root = el.scrollingElement || el.documentElement; if (root && this.roomToScroll(root, axis, sign)) return root; continue; }
      if (el.nodeType !== 1 || el === el.ownerDocument.body || el === el.ownerDocument.documentElement) continue;
      if (!this.roomToScroll(el, axis, sign)) continue;
      if (wide) {
        // A code box or a small list in the middle is not what "scroll" means,
        // but everything inside an open dialog is.
        const r = el.getBoundingClientRect();
        if ((r.width < innerWidth * 0.4 || r.height < innerHeight * 0.4) && !el.closest('[role=dialog],[aria-modal=true],dialog')) continue;
      }
      return el;
    }
    return null;
  },
  // Scrolls what a person would: the panel that holds the element, else what
  // fills the middle of the window, else the page, else the largest panel.
  scrollLike(direction, amount, ref) {
    let from = null;
    if (ref != null) {
      const got = this.byRef(ref);
      if (got.error) return { success: false, reason: 'stale_ref', staleKind: this.staleKind(got), error: 'Element @' + ref + ' cannot be resolved (DOM changed). Re-observe.' };
      from = got.el;
    }
    const axis = direction === 'left' || direction === 'right' ? 'x' : 'y';
    const sign = direction === 'up' || direction === 'left' || direction === 'top' ? -1 : 1;
    let el = null;
    if (from) el = this.scrollerFor(from, axis, sign, false);
    else {
      let mid = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
      for (let i = 0; mid && mid.shadowRoot && i < 8; i++) { const inner = mid.shadowRoot.elementFromPoint(innerWidth / 2, innerHeight / 2); if (!inner || inner === mid) break; mid = inner; }
      el = this.scrollerFor(mid || document.documentElement, axis, sign, true);
      if (!el) {
        let best = 0;
        for (const node of this.deepAll('*')) {
          const area = node.clientWidth * node.clientHeight;
          if (area > best && node.clientHeight >= 40 && this.roomToScroll(node, axis, sign) && this.visible(node)) { best = area; el = node; }
        }
      }
    }
    const root = document.scrollingElement || document.documentElement;
    const at = node => axis === 'x' ? node.scrollLeft : node.scrollTop;
    const max = node => Math.max(0, axis === 'x' ? node.scrollWidth - node.clientWidth : node.scrollHeight - node.clientHeight);
    const box = from || el || document.documentElement;
    const r = this.absRect(box);
    const x = Math.min(Math.max(r.left + r.width / 2, 2), innerWidth - 2), y = Math.min(Math.max(r.top + r.height / 2, 2), innerHeight - 2);
    if (!el) return { success: true, info: { moved: 0, at: Math.round(at(root)), max: Math.round(max(root)), x: x, y: y } };
    const before = at(el);
    const step = Number(amount) || (axis === 'x' ? 650 : Math.min(650, Math.max(80, el.clientHeight * 0.85)));
    const by = direction === 'top' ? -before : direction === 'bottom' ? max(el) - before : sign * step;
    el.scrollBy(axis === 'x' ? { left: by, behavior: 'instant' } : { top: by, behavior: 'instant' });
    const inner = el !== el.ownerDocument.scrollingElement && el !== el.ownerDocument.documentElement;
    const named = inner ? (el.getAttribute('aria-label') || tauLabelledBy(el) || el.id || el.getAttribute('role') || el.tagName.toLowerCase()) : undefined;
    return { success: true, info: { moved: Math.round(at(el) - before), at: Math.round(at(el)), max: Math.round(max(el)), panel: named && String(named).slice(0, 40), x: x, y: y } };
  },
  // Where typed text would go: a visible field, the hidden box an editor or a
  // terminal reads from, or something that listens to plain keys (a grid cell,
  // a sheet painted on a canvas).
  typingTarget() {
    if (!document.hasFocus()) return { kind: 'none' };
    const el = this.deepActive();
    if (!el || !el.closest || (/^(BODY|HTML)$/.test(el.tagName) && !el.isContentEditable)) {
      // Some sheets never take the focus: once clicked, they listen to the whole page.
      const last = tauWatch.touched;
      const drawn = last && last.isConnected && last.closest && (last.closest('canvas') || this.drawnOnCanvas(last));
      if (drawn) return { kind: 'keys', drawn: true, label: '', tag: 'canvas' };
      if (!el || !el.closest) return { kind: 'none' };
    }
    const field = this.editableTarget(el);
    const about = { label: this.label(field || el).slice(0, 80), tag: el.tagName.toLowerCase() };
    if (field) {
      const abs = this.absRect(field), s = (field.ownerDocument.defaultView || window).getComputedStyle(field);
      const seen = !tauHelperBox(field) && abs.width > 4 && abs.height > 4 && parseFloat(s.opacity) > 0.05 && s.visibility !== 'hidden' && abs.left + abs.width > 0 && abs.top + abs.height > 0 && abs.left < innerWidth && abs.top < innerHeight;
      if (seen) return Object.assign(about, { kind: 'field', share: this.shareOf(field), late: this.answersLate(field), cells: !!field.closest('[role=grid],[role=treegrid],[role=gridcell],td,th') });
      return Object.assign(about, this.drawnOnCanvas(field) ? { kind: 'keys', drawn: true } : { kind: 'proxy' });
    }
    return el.closest('[role=grid],[role=treegrid],[role=gridcell],[role=application],td,th,canvas') ? Object.assign(about, { kind: 'keys', drawn: !!el.closest('canvas') }) : { kind: 'none' };
  },
  // How many letters fit in one small box of several that share a text: a code
  // of six digits, a card number. 0 for any other field.
  shareOf(field) {
    if (field.tagName !== 'INPUT') return 0;
    if (field.maxLength > 0 && field.maxLength < 5) return field.maxLength;
    const wide = one => Math.round(one.getBoundingClientRect().width), width = wide(field);
    for (let up = field.parentElement, i = 0; up && width <= 80 && i < 4; up = up.parentElement, i++) {
      if (Array.from(up.querySelectorAll('input')).filter(one => one.type === field.type && wide(one) === width).length > 3) return 1;
    }
    return 0;
  },
  // A grid of real cells takes a whole table at once, the way it takes a paste.
  async pasteCells(text) {
    const el = this.deepActive(), parts = text.split(/[\\t\\n]+/).filter(Boolean);
    const arrived = () => { const shown = document.body.innerText; return parts.every(part => shown.includes(part)); };
    if (!el || arrived()) return false;
    const data = new DataTransfer();
    data.setData('text/plain', text);
    if (el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true, composed: true }))) return false;
    for (let i = 0; i < 20; i++) { if (arrived()) return true; await this.frameTick(); }
    return false;
  },
  // Several lines go into a code editor or a terminal as one paste, the way a
  // person brings them there: typed, an editor indents every line a second time
  // and closes brackets twice. A paste that comes through to the window was
  // taken by nobody.
  pasteText(text) {
    const el = this.deepActive(), win = el && el.ownerDocument.defaultView;
    if (!win) return false;
    let free = false;
    const through = event => { free = !event.defaultPrevented; };
    const data = new DataTransfer();
    data.setData('text/plain', text);
    win.addEventListener('paste', through);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true, composed: true }));
    win.removeEventListener('paste', through);
    return !free;
  },
  // The first box around a hidden field that has a real size is the editor it
  // belongs to. When that box is painted on a canvas, only keys work in it.
  drawnOnCanvas(field) {
    for (let p = field.parentNode, guard = 0; p && guard++ < 40; p = p.parentNode || p.host || (p.defaultView && p.defaultView !== window && p.defaultView.frameElement)) {
      if (p.nodeType !== 1) continue;
      const r = this.absRect(p);
      if (r.width < 120 || r.height < 40 || r.left + r.width <= 0 || r.top + r.height <= 0) continue;
      if (/^(HTML|BODY|IFRAME)$/.test(p.tagName) && p.ownerDocument !== document) continue;
      // A narrow strip beside the text is a preview of it, not the text.
      for (const canvas of p.querySelectorAll('canvas')) { const c = canvas.getBoundingClientRect(); if (c.width > Math.max(100, r.width / 6) && c.height > 40) return true; }
      return false;
    }
    return false;
  },
`;
