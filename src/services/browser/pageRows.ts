/**
 * Keeps a number or a spot on the thing it was given for. Pages write other
 * words into rows that stay, sort them, or build all of them anew, so the same
 * element, or the one at the same place, may stand for something else by now.
 * "Delete" stands in every row: only the words of the row tell which is meant.
 */

/** Shared by the list of elements and the page tools. */
export const PAGE_ROWS_JS = `
  // What lies directly in an element, also in a web component or in a frame of the same site.
  // A field that is called "children" hides the list of that name of its form.
  function tauKids(el) {
    const kids = [];
    let page = null;
    try { page = /^I?FRAME$/.test(el.tagName) && el.contentDocument; } catch (e) {}
    if (page && page.documentElement) return [page.documentElement];
    for (const from of [el.shadowRoot, el]) for (let one = from && from.firstElementChild; one; one = one.nextElementSibling) kids.push(one);
    return kids;
  }
  // What an element or a row says. Where it has no words, a key or the label of a button tells it from others.
  // Behind the ~~ stands what it only shows: a page can swap a picture, and it is still the same thing.
  function tauSays(el) {
    let words = '';
    const read = from => {
      for (let one = from.firstChild; one && words.length < 600; one = one.nextSibling) {
        if (one.nodeType === 3) { const text = one.data.trim(); if (text) words += ' ' + text.slice(0, 600); }
        else if (one.nodeType === 1 && !/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(one.tagName)) { if (one.shadowRoot) read(one.shadowRoot); read(one); }
      }
    };
    if (el.shadowRoot) read(el.shadowRoot);
    read(el);
    words = tauCollapse(words).slice(0, 600);
    if (/\\p{L}/u.test(words)) return words;
    if (el.attributes.length > 1) for (const { name, value } of el.attributes) if (name.startsWith('data-') && value.length < 80 && /\\p{L}/u.test(value) && /\\d/.test(value)) words += ' ' + value;
    const from = '[aria-label],[title],img,image,use', one = el.matches(from) ? el : el.querySelector(from), first = (...names) => names.map(name => one.getAttribute(name)).find(Boolean) || '';
    if (!one) return tauCollapse(words);
    const label = first('aria-label', 'title', 'alt'), button = label && el.matches('a,button,input,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=option]');
    return tauCollapse(words + (button ? ' ' : ' ~~ ') + (label || first('src', 'href', 'xlink:href').slice(-200)));
  }
  // Whether two that stand side by side are of one kind, as the rows of a list are.
  function tauAlike(a, b) {
    if (a.tagName !== b.tagName) return false;
    const looks = a.getAttribute('class'), made = el => tauKids(el).map(one => one.tagName).join();
    return (!!looks && looks === b.getAttribute('class')) || made(a) === made(b);
  }
  // The words that can name something. A number changes ("1.2K", "5 min"), and then it is still the same thing.
  function tauNames(text) { return new Set((text.split('~~')[0].toLowerCase().match(/[\\p{L}\\d]*\\p{L}[\\p{L}\\d]*/gu) || []).filter(word => !/^\\d+\\p{L}{1,3}$/u.test(word))); }
  // Which of \`rows\` says now what \`row\` said when it was looked at, and whether only a part
  // of it. \`others\` stood beside it then: [element, words, place in the list].
  // \`none\`: its words do not tell it from them, and the list has not moved on.
  function tauRowNow(row, rows, was, others, says) {
    if (others.some(one => one[1] === was)) return { none: true };
    const beside = others.map(one => tauNames(one[1])), shared = part => beside.filter(one => one.has(part)).length;
    const own = [...tauNames(was)], rare = own.filter(part => !shared(part)), marks = rare.length ? rare : own.filter(part => shared(part) * 2 < beside.length);
    const alike = rows.filter(one => one.tagName === row.tagName), same = alike.filter(one => says(one) === was);
    if (marks.length) {
      if (same.length) return same.length === 1 ? { row: same[0] } : {};
      const known = new Set(others.map(one => one[1]));
      const found = alike.filter(one => { const now = says(one), has = tauNames(now); return !known.has(now) && marks.filter(part => has.has(part)).length * 2 > marks.length; });
      return found.length === 1 ? { row: found[0], changed: true } : {};
    }
    const named = others.filter((one, i) => beside[i].size), told = named.length ? named : others;
    const stay = told.filter(([el, words, nth]) => { const now = el.isConnected ? el : rows[nth]; return !!now && says(now) === words; });
    if (stay.length * 2 >= told.length) return { none: true };
    return same.length === 1 ? { row: same[0] } : own.length ? {} : { none: true };
  }
  // What is in the row \`now\` where \`el\` is, or was, in \`row\`.
  function tauCounterpart(el, row, now) {
    if (now === row && row.contains(el)) return el;
    const way = [];
    let at = el;
    for (; at && at !== row; at = at.parentElement) if (at.parentElement) way.unshift(tauKids(at.parentElement).indexOf(at));
    if (at) {
      for (at = now; at && way.length;) at = tauKids(at)[way.shift()];
      if (at && at.tagName === el.tagName) return at;
    }
    // One of the rows may hold something more, or it alone was drawn anew: then it is the only one of its kind.
    const alike = Array.from(now.querySelectorAll(el.tagName)).filter(one => tauPlain(one.textContent) === tauPlain(el.textContent) && one.getAttribute('aria-label') === el.getAttribute('aria-label'));
    return alike.length === 1 ? alike[0] : null;
  }
`;

/**
 * Run by the list of elements, once it stands: notes what each control stands
 * for. `rows` holds the rows found for controls that have others like them. The
 * list `basis` is the one that the running call was written for.
 */
export const NOTE_MEANINGS_JS = `
  const noteMeanings = (elements, rows, nodeOf, state, base, basis) => {
    const saying = new Map(), says = row => { if (!saying.has(row)) saying.set(row, tauSays(row)); return saying.get(row); };
    const told = new Map(elements.map(entry => [entry, tauSays(nodeOf(entry))]));
    const known = state.meanings || (state.meanings = new WeakMap());
    // All controls in the same rows share one note of them, also with the list before, where nothing has changed.
    const shared = new Map(), equal = (a, b) => a.length === b.length && a.every((one, i) => one[0] === b[i][0] && one[1] === b[i][1] && one[2] === b[i][2]);
    const once = (key, last, make) => {
      if (!shared.has(key)) { const all = make(); shared.set(key, last && equal(last, all) ? last : all); }
      return shared.get(key);
    };
    for (const entry of elements) {
      const el = nodeOf(entry), place = rows.get(entry), before = known.get(el) || [], last = before[before.length - 1] || {};
      const now = place
        ? { base: base, own: told.get(entry), row: place.row, list: place.list, nth: place.group.get(place.row), was: says(place.row), rows: once(place.group, last.rows, () => [...place.group].map(([row, nth]) => [row, says(row), nth])) }
        : { base: base, own: told.get(entry), alike: once(entry.tag, last.alike, () => elements.filter(other => other.tag === entry.tag).map(other => [nodeOf(other), told.get(other), 0])) };
      // What a list says again was known from the older one already.
      if (last.own === now.own && last.row === now.row && last.was === now.was && last.rows === now.rows && last.alike === now.alike) continue;
      // However many steps a reply has, the list that it was written for stays known.
      const then = before.filter(note => note.base <= basis).length - 1;
      known.set(el, before.slice(Math.max(0, Math.min(then, before.length - 5))).concat(now));
    }
  };
`;

/** Members of the page tools. */
export const PAGE_MEANT_JS = `
  // Which number stands now for what @ref stood for in the last list up to 'basis':
  // the same one, another one, or null when that has gone or nobody can tell. 0 is a number like any other.
  meant(ref, basis) {
    const state = window.__tauRefState, page = window.__tauPageState;
    page.sure = null;
    const el = state && state.idToElement instanceof Map ? state.idToElement.get(ref) || (state.retired && state.retired.get(ref)) : null;
    const noted = one => ((state.meanings && state.meanings.get(one)) || []).filter(note => note.base <= basis).pop();
    const then = el && noted(el);
    if (!then) return { ref: ref };
    const live = this.liveInTopTree(el);
    const named = text => [...tauNames(text)].sort().join(' ');
    const give = (now, row, changed) => {
      if (!now || !this.liveInTopTree(now)) return { ref: null };
      // In a row that was drawn anew, "Add" can have become "Remove" by now.
      if (now !== el && named(tauSays(now)) !== named(then.own)) return { ref: null };
      const known = now === el ? ref : state.elementToId.get(now);
      let to = known !== undefined && state.idToElement.get(known) === now ? known : null;
      if (to === null && !live) {
        // Built anew, and in no list yet: it takes the number over. Whoever asks again gets the same answer.
        to = ref;
        state.elementToId.set(now, to);
        state.idToElement.set(to, now);
        state.meanings.set(now, [Object.assign({}, then, { row: then.row && row, taken: true })]);
      }
      page.sure = to !== null ? { el: now, ref: ref, basis: basis, to: to } : null;
      return { ref: to, moved: now !== el || !!then.taken, changed: changed };
    };
    if (then.row) {
      if (then.row.isConnected && tauSays(then.row) === then.was) return give(tauCounterpart(el, then.row, then.row), then.row);
      const rows = tauKids(then.list), found = tauRowNow(then.row, rows, then.was, then.rows.filter(one => one[2] !== then.nth), tauSays);
      if (found.none) return { ref: ref };
      return found.row ? give(tauCounterpart(el, then.row, found.row), found.row, found.changed && rows.indexOf(found.row) !== then.nth) : { ref: null };
    }
    // Alone of its kind, it may still be a name in a list that was written anew.
    // Where nothing shows that, it is only called something else now.
    const says = live ? tauSays(el) : then.own, said = words => then.alike.filter(one => one[1] === words).length;
    if (says === then.own || !tauNames(then.own).size || said(then.own) > 1) return { ref: ref };
    const same = Array.from(el.getRootNode().querySelectorAll(el.tagName)).filter(one => one.childElementCount === el.childElementCount && this.visible(one) && tauSays(one) === then.own);
    const before = same.length === 1 && noted(same[0]), movedOn = said(says) > 0 || (before && before.own !== then.own);
    return movedOn && same.length === 1 ? give(same[0], same[0]) : same.length || movedOn ? { ref: null } : { ref: ref };
  },
`;
