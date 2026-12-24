/**
 * Keeps x/y on what was seen there. Between a look and the press a page can
 * scroll, make room for a message, get another size, sort its rows or draw them
 * anew, and then the same pixels show something else. So the page notes what
 * stands where when it is looked at, and tells later where that is now. A thing
 * is followed wherever it went (pageRows.ts), except for what an own press has
 * moved: then its old place is meant. An empty spot of a board or a map goes
 * with what lies around it.
 */

/** Where spots of an earlier look are now: one that was at `at` is at `x + kx * at.x`, `y + ky * at.y`. */
export interface SpotsNow {
  x: number;
  y: number;
  kx: number;
  ky: number;
  /** They are elsewhere now, or were brought back on screen. */
  moved: boolean;
  /** All of them are on screen. */
  inside: boolean;
  /** Why nobody can tell where they are, or why they cannot be reached. */
  lost?: "size" | "mixed" | "covered" | "outside" | "gone";
  /** The name of a button there, when only a part of what its row said led to it. */
  unsure?: string;
  /** It is only hidden: the mouse may bring it back, as it does with the controls of a film. */
  asleep?: boolean;
  /** The part of `__tauPageState.sought` that the browser has to bring on screen first. */
  show?: { x: number; y: number; width: number; height: number };
}

/** A look never holds the page up for longer, however much is on it. */
const LOOK_MS = 30;

/** What stands outside of the window can still have a part in it, but is not worth as much time. */
const BEYOND_MS = 10;

/** Members of the page tools; they always run in the page itself, not in a frame that is being worked in. */
export const PAGE_LOOKS_JS = `
  // The element around another one, out of web components and frames of the same site.
  around(el) {
    const outer = el.parentElement || (el.parentNode && el.parentNode.host);
    if (outer) return outer;
    try { const win = el.ownerDocument.defaultView; return win && win !== window ? win.frameElement : null; } catch (e) { return null; }
  },
  shows(el) { return /^canvas$/i.test(el.tagName) ? el.width + 'x' + el.height : tauSays(el); },
  drawn(el) {
    return el.checkVisibility ? el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) : el.getClientRects().length > 0;
  },
  // A style sheet of its own: nothing in the page is touched for it.
  scrollbar(shown) {
    const state = window.__tauPageState, sheets = document.adoptedStyleSheets.filter(one => one !== state.bare);
    if (!shown) { state.bare = new CSSStyleSheet(); state.bare.replaceSync('html{scrollbar-width:none!important}'); sheets.push(state.bare); }
    document.adoptedStyleSheets = sheets;
  },
  // Notes what can be seen and pressed: in the window, or with 'whole' on the whole page.
  look(key, whole) {
    const began = performance.now(), all = new Map(), beyond = [], state = window.__tauPageState;
    const keep = (el, outer, r, nth) => {
      const was = { outer: outer, left: r.left, top: r.top, width: r.width, height: r.height, across: el.scrollLeft, down: el.scrollTop, nth: nth };
      all.set(el, was);
      if (outer && !all.has(outer)) keep(outer, this.around(outer), this.absRect(outer));
      return was;
    };
    // 'clip' holds what can be seen at most of a part that stands in the flow, that is placed over it, that is fixed.
    const visit = (el, outer, nth, clip, far) => {
      if (performance.now() - began > (far ? ${BEYOND_MS} : ${LOOK_MS})) return;
      const r = this.absRect(el), style = getComputedStyle(el), position = style.position;
      const most = position === 'fixed' ? clip.fixed : position === 'absolute' ? clip.placed : clip.flow;
      const box = { left: Math.max(r.left, most.left), top: Math.max(r.top, most.top), right: Math.min(r.left + r.width, most.right), bottom: Math.min(r.top + r.height, most.bottom) };
      const seen = box.right > box.left && box.bottom > box.top;
      if (!seen && r.width && r.height && !far) { beyond.push([el, outer, nth, clip]); return; }
      if (seen && this.drawn(el)) {
        const was = keep(el, outer, r, nth);
        if (style.pointerEvents !== 'none') was.box = box;
        // How high it lies: what flows in the page lies under what is placed over it.
        const depth = position === 'static' || style.zIndex === 'auto' ? NaN : +style.zIndex, over = /^DIALOG$/.test(el.tagName) || el.hasAttribute('popover');
        was.high = over ? 1e9 : !Number.isNaN(depth) ? depth : style.transform !== 'none' || style.opacity < 1 ? 0 : position === 'static' ? undefined : 'as inside';
        if (r.width * r.height < innerWidth * innerHeight / 4 || /^canvas$/i.test(el.tagName)) was.shows = this.shows(el);
      }
      const flow = /^(HTML|BODY)$/.test(el.tagName) || (style.overflowX === 'visible' && style.overflowY === 'visible') ? most : box;
      const inner = { flow: flow, placed: position !== 'static' || style.transform !== 'none' ? flow : clip.placed, fixed: clip.fixed };
      let i = 0, page = null;
      for (const from of [el.shadowRoot, el]) for (let one = from && from.firstElementChild; one; one = one.nextElementSibling) visit(one, el, i++, inner, far);
      try { page = /^I?FRAME$/.test(el.tagName) && el.contentDocument; } catch (e) {}
      if (page && page.documentElement) visit(page.documentElement, el, i, { flow: box, placed: box, fixed: box }, far);
    };
    const page = document.documentElement, most = whole ? { left: -1e9, top: -1e9, right: 1e9, bottom: 1e9 } : { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    keep(page, null, this.absRect(page), 0);
    visit(page, null, 0, { flow: most, placed: most, fixed: most }, false);
    for (const [el, outer, nth, clip] of beyond) visit(el, outer, nth, clip, true);
    // Large ones, as the posts of a feed, only where others like them stand beside them.
    all.forEach((was, el) => {
      if (was.shows === undefined && was.box && [el.previousElementSibling, el.nextElementSibling].some(one => one && one.tagName === el.tagName)) was.shows = this.shows(el);
    });
    state.looks = [{ key: key, all: all, width: innerWidth, height: innerHeight, touched: new Set() }].concat(state.looks || []).slice(0, 2);
  },
  // Where spots of that look are now. With 'scrolls' they are brought back on screen, if they were on it.
  async follow(key, spots, scrolls, again) {
    const look = (window.__tauPageState.looks || []).find(one => one.key === key), page = document.documentElement;
    if (!look || !look.all.has(page)) return null;
    const all = look.all, kids = new Map(), stands = new Map(), state = window.__tauPageState;
    all.forEach((was, el) => { if (kids.has(was.outer)) kids.get(was.outer).push(el); else kids.set(was.outer, [el]); });
    const xs = spots.map(at => at[0]), ys = spots.map(at => at[1]);
    const left = Math.min(...xs), right = Math.max(...xs), top = Math.min(...ys), bottom = Math.max(...ys);
    const near = (a, b, by = 1) => Math.abs(a[0] - b[0]) < by && Math.abs(a[1] - b[1]) < by;
    const holds = (outer, inner) => { for (let e = inner; e; e = this.around(e)) if (e === outer) return true; return false; };
    const controls = 'a,button,input,select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=option]';
    // How far a thing is from the corner of what is around it, however that is scrolled. A page moves as a whole.
    const turn = (el, x, y) => /^(HTML|BODY)$/.test(el.tagName) && (el === el.ownerDocument.documentElement || el === el.ownerDocument.scrollingElement) ? [0, 0] : [x, y];
    const wasIn = (el, outer) => { const a = all.get(el), b = all.get(outer), by = turn(outer, b.across, b.down); return [a.left - b.left + by[0], a.top - b.top + by[1]]; };
    const isIn = (el, outer) => { const a = this.absRect(el), b = this.absRect(outer), by = turn(outer, outer.scrollLeft, outer.scrollTop); return [a.left - b.left + by[0], a.top - b.top + by[1]]; };
    let unsure = false;
    // What stands now for something that was seen: itself, another one that says what it said, or nothing.
    const nowOf = el => { if (!stands.has(el)) stands.set(el, el === page ? el : trace(el)); return stands.get(el); };
    const trace = el => {
      const was = all.get(el), home = nowOf(was.outer), live = this.liveInTopTree(el), at = live && this.around(el), says = one => this.shows(one);
      if (!home) return at && at !== was.outer && was.shows && says(el) === was.shows ? el : null;
      const own = live && (home === was.outer || at === home), beside = was.shows === undefined ? [] : kids.get(was.outer).filter(one => one !== el && all.get(one).shows !== undefined && tauAlike(one, el));
      if (own && (!beside.length || says(el) === was.shows)) return el;
      const rows = tauKids(home);
      if (beside.length) {
        const others = beside.map(one => [one, all.get(one).shows, all.get(one).nth]), found = tauRowNow(el, rows, was.shows, others, says);
        if (found.row) { if (found.changed && rows.indexOf(found.row) !== was.nth) unsure = true; return found.row; }
        // A button may be called something else now. A row that holds one and says something else is another row.
        const renamed = () => own && !el.querySelector(controls) && !others.some(one => one[1] === says(el)) && beside.filter(one => this.liveInTopTree(one) && says(one) === all.get(one).shows).length * 2 >= beside.length;
        if (!found.none && !renamed()) return null;
      }
      if (own) return el;
      // Built anew: the only one that fits, the one that is made just like it, or the one that stands where it stood.
      const names = [...tauNames(was.shows || '')], fits = one => { const has = tauNames(says(one)); return names.filter(part => has.has(part)).length * 2 > names.length || !names.length; };
      const fresh = rows.filter(one => one.tagName === el.tagName && (home !== was.outer || !all.has(one)) && fits(one)), same = rows[was.nth];
      const twins = fresh.length > 1 ? fresh.filter(one => one.outerHTML === el.outerHTML) : fresh;
      return twins.length === 1 ? twins[0] : fresh.includes(same) && near(isIn(same, home), wasIn(el, was.outer), 2 + Math.min(was.width, was.height) / 4) ? same : null;
    };
    // What an own press put elsewhere, and not what stands beside it as well.
    const pushed = first => {
      const whole = tauWatch.whole(first);
      if (![...look.touched].some(one => one === whole || holds(first, one))) return null;
      for (let e = first, outer; (outer = all.get(e).outer); e = outer) {
        const one = nowOf(e), home = nowOf(outer), by = k => { const a = wasIn(k, outer), b = isIn(nowOf(k), home); return [b[0] - a[0], b[1] - a[1]]; }, own = by(e);
        if (near(own, [0, 0], 2)) continue;
        const loose = k => { const style = getComputedStyle(k); return /absolute|fixed/.test(style.position) || style.transform !== 'none'; };
        const free = loose(one), nth = all.get(e).nth, list = tauKids(home), beside = kids.get(outer).filter(k => k !== e && all.get(k).width && nowOf(k) && (free || !loose(nowOf(k))));
        const along = beside.filter(k => near(by(k), own, 2)).length;
        if (beside.some(k => all.get(k).nth < nth !== list.indexOf(nowOf(k)) < list.indexOf(one))) return outer;
        if (free ? along * 2 < beside.length || !beside.length : !along && beside.some(k => all.get(k).nth > nth)) return outer;
      }
      return null;
    };
    // How what lies on a board or a map was moved, stretched or turned: most of it must agree.
    const together = (el, one) => {
      const was = all.get(el), lie = [], pairs = [], endless = document.getAnimations().filter(a => a.effect && !Number.isFinite(a.effect.getComputedTiming().endTime)).map(a => a.effect.target);
      const gather = outer => (kids.get(outer) || []).forEach(k => {
        const w = all.get(k), size = w.width * w.height;
        if (size && size * 4 < was.width * was.height) lie.push([Math.hypot(w.left + w.width / 2 - left, w.top + w.height / 2 - top), k, w]); else gather(k);
      });
      gather(el);
      for (const [, k, w] of lie.sort((a, b) => a[0] - b[0])) {
        const n = nowOf(k), r = n && !tauWatch.isBusy(n) && !endless.some(e => e && e.contains(n)) && this.drawn(n) && this.absRect(n);
        if (!r || !r.width) continue;
        const a = wasIn(k, el), b = isIn(n, one);
        if (pairs.push([[a[0] + w.width / 2, a[1] + w.height / 2], [b[0] + r.width / 2, b[1] + r.height / 2]]) > 11) break;
      }
      const agree = (k, t) => pairs.filter(([a, b]) => near([k[0] * a[0] + t[0], k[1] * a[1] + t[1]], b, 2)).length;
      if (pairs.length < 4) return undefined;
      if (agree([1, 1], [0, 0]) * 2 >= pairs.length) return { k: [1, 1], t: [0, 0] };
      const r = this.absRect(one), size = [r.width / was.width, r.height / was.height];
      let best = null, most = pairs.length * .75 - 1e-9;
      for (const [a, b] of pairs) for (const [c, d] of pairs) {
        const k = [0, 1].map(i => Math.abs(a[i] - c[i]) > 8 ? (b[i] - d[i]) / (a[i] - c[i]) : size[i]), t = [0, 1].map(i => b[i] - k[i] * a[i]), n = agree(k, t);
        if (n > most) { best = { k: k, t: t }; most = n; }
      }
      return best;
    };
    // Where the spots are that lay on 'el', which is 'one' now.
    const put = (el, one, ground) => {
      const was = all.get(el), r = this.absRect(one), of = (a, b) => b && Math.abs(a - b) >= 1.5 ? a / b : 1, size = [of(r.width, was.width), of(r.height, was.height)], other = size[0] !== 1 || size[1] !== 1;
      // Its inside is laid out anew: nobody can tell from here what is where.
      if (other && (/^(IFRAME|FRAME|EMBED|OBJECT|HTML|BODY)$/.test(one.tagName) ? size[0] !== 1 : /^canvas$/i.test(one.tagName) && this.shows(one) !== was.shows)) return { lost: 'size' };
      const button = one.matches('svg,canvas,video,picture,label,' + controls), rule = ground && !button ? together(el, one) : undefined;
      // Told once: where things never come to rest, the place is all there is.
      if (rule === null && (other || state.restless !== one)) { state.restless = one; return { lost: 'mixed' }; }
      if (rule) state.restless = null;
      // What holds words or other things only got longer or shorter at its end, as long as the spot is still on it.
      if (!button && size[0] === 1 && bottom - was.top <= r.height && (one.childElementCount || one.textContent.trim())) size[1] = 1;
      const at = (k, t, then, now) => ({ el: one, kx: k[0], ky: k[1], x: r.left - now[0] + k[0] * (then[0] - was.left) + t[0], y: r.top - now[1] + k[1] * (then[1] - was.top) + t[1] });
      const none = [0, 0], share = at(size, none, none, none), by = rule && at(rule.k, rule.t, turn(el, was.across, was.down), turn(one, one.scrollLeft, one.scrollTop));
      // What got smaller is still pressed on itself, not beside it.
      const on = by && (!other || [[left, top], [right, bottom]].every(([x, y]) => { const a = by.x + by.kx * x - r.left, b = by.y + by.ky * y - r.top; return a >= 0 && b >= 0 && a <= r.width && b <= r.height; })) ? by : share;
      const still = on.kx === 1 && on.ky === 1;
      return Object.assign(on, { moved: !still || !near([on.x, on.y], none), bare: ground && (!still || other || !near([on.x - r.left + was.left, on.y - r.top + was.top], none)) });
    };
    const there = one => { const r = one && this.drawn(one) && this.absRect(one); return !!r && r.width > 0 && r.height > 0; };
    // A picture that was exchanged leaves what it filled: the card it stands on is still there.
    const filled = el => {
      const was = all.get(el), outer = all.get(was.outer);
      return !nowOf(el) && !tauNames(was.shows || '').size && !el.matches(controls) && outer.shows !== undefined && was.width * was.height * 2 > outer.width * outer.height;
    };
    const find = first => {
      while (first !== page && filled(first)) first = all.get(first).outer;
      const one = nowOf(first), away = one && there(one) && pushed(first);
      if (away) return put(away, nowOf(away), true);
      if (one && (there(one) || one === page)) return put(first, one, kids.has(first));
      // Hidden, or a list that is scrolled holds only what can be seen: then it may come back when the place is shown.
      const scrolled = () => { for (let e = all.get(first).outer; e; e = all.get(e).outer) if (!near([all.get(e).across, all.get(e).down], [e.scrollLeft, e.scrollTop])) return true; return false; };
      if (!one && !scrolled()) return { lost: 'gone' };
      let e = first;
      do e = all.get(e).outer; while (e !== page && !there(nowOf(e)));
      return Object.assign(put(e, nowOf(e), false), { lacks: one ? 'asleep' : 'away' });
    };
    // What was seen there and had nothing else in it that was: several where one lay over the other.
    const held = new Set(), slack = spots.length > 1 ? 1 : 0;
    all.forEach(({ box }, el) => { if (el !== page && box && box.left <= left + slack && box.top <= top + slack && box.right >= right - slack && box.bottom >= bottom - slack) held.add(el); });
    held.forEach(el => { for (let e = all.get(el).outer; e; e = all.get(e).outer) held.delete(e); });
    if (!held.size) held.add(page);
    const inWindow = (x, y) => { const v = visualViewport; return x >= v.offsetLeft && y >= v.offsetTop && x <= v.offsetLeft + v.width && y <= v.offsetTop + v.height; };
    const onIt = (el, x, y) => { const hit = this.elementAt(x, y); return !!hit && (holds(el, hit) || holds(hit, el)); };
    // How a box around it that does not show the spot can be moved, if there is one.
    const cutBy = (el, x, y) => {
      for (let e = el, free = getComputedStyle(el).position; free !== 'fixed' && (e = this.around(e));) {
        const style = getComputedStyle(e), r = this.absRect(e), frame = /^I?FRAME$/.test(e.tagName);
        if (/^(HTML|BODY)$/.test(e.tagName) || (free === 'absolute' && style.position === 'static' && style.transform === 'none')) continue;
        if ((frame || style.overflowX !== 'visible') && (x < r.left || x > r.left + r.width)) return frame ? 'auto' : style.overflowX;
        if ((frame || style.overflowY !== 'visible') && (y < r.top || y > r.top + r.height)) return frame ? 'auto' : style.overflowY;
        free = style.position;
      }
      return '';
    };
    // The one that lay on top then. What only covers the whole window, one looks through.
    const around = el => { const list = []; for (let e = el; e; e = all.get(e).outer) list.unshift(e); return list; };
    const high = (el, under) => {
      let own;
      for (let e = el; e !== under; e = all.get(e).outer) { const one = all.get(e).high; if (typeof one === 'number' || (one && own === undefined)) own = one === 'as inside' ? 0 : one; }
      return all.get(el).width * all.get(el).height >= look.width * look.height ? -1e9 : own === undefined ? -.5 : own;
    };
    const seen = [...held].reduce((a, b) => { const of = around(b), under = around(a).filter((e, i) => e === of[i]).pop(); return high(a, under) > high(b, under) ? a : b; });
    const choose = () => { stands.clear(); unsure = false; return find(seen); };
    const wasShown = left >= 0 && top >= 0 && right <= look.width && bottom <= look.height;
    for (let turns = again ? 2 : 0; ; turns++) {
      let at = choose();
      // What slides into place is met where it comes to rest. Its first frames can still look like rest. What turns forever is no such thing.
      const slides = document.getAnimations().some(one => one.playState === 'running' && one.effect && Number.isFinite(one.effect.getComputedTiming().endTime));
      if (!at.lost && (at.moved || slides)) { await this.steady(at.el, slides ? 3 : 1); at = choose(); }
      if (at.lost) return { lost: at.lost };
      const to = spots.map(([x, y]) => [at.x + at.kx * x, at.y + at.ky * y]), cut = at.moved && cutBy(at.el, ...to[0]), inside = !cut && to.every(([x, y]) => inWindow(x, y));
      const where = { x: at.x, y: at.y, kx: at.kx, ky: at.ky, moved: at.moved || turns > 0, inside: inside };
      if (at.lacks && (inside || turns > 1 || !scrolls || !wasShown)) return Object.assign(where, { lost: 'gone', asleep: at.lacks === 'asleep' });
      if (!scrolls || !wasShown || (inside && (!at.moved || onIt(at.el, ...to[0])))) {
        const hit = (at.bare || unsure) && this.elementAt(...to[0]), button = hit && hit.closest(controls);
        // The empty spot is not empty any more.
        if (at.bare && button && button !== at.el && holds(at.el, button)) return { lost: 'mixed' };
        return Object.assign(where, unsure && button ? { unsure: this.buttonName(hit) } : {});
      }
      // Bringing the middle of something large on screen would not show the spot, and what a page keeps hidden is not moved by force.
      const box = this.absRect(at.el), large = box.width > innerWidth || box.height > innerHeight;
      if (turns > 1 || (inside && (turns || large)) || /hidden|clip/.test(cut)) return { lost: inside ? 'covered' : 'outside' };
      if (turns || large) {
        const tos = [0, 1].map(i => to.map(one => one[i])), from = tos.map(one => Math.min(...one));
        state.sought = at.el;
        return { show: { x: from[0] - box.left, y: from[1] - box.top, width: Math.max(...tos[0]) - from[0] + 1, height: Math.max(...tos[1]) - from[1] + 1 } };
      }
      this.scrollTo(at.el, true);
      await this.frameTick();
    }
  },
`;
