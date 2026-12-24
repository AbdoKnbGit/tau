/**
 * Proof-of-effect receipts.
 *
 * Run: bun run src/services/browser/effects.test.ts
 */

import {
  buildStateProbeScript,
  diffEffect,
  formatEffect,
  isMutatingAction,
  STATE_PROBE_SCRIPT,
  type PageStateSnapshot,
} from "./effects.js";

let passed = 0;
let failed = 0;

function assert(condition: boolean, hint: string): void {
  if (!condition) throw new Error(hint);
}

function test(name: string, fn: () => void): void {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (error: unknown) {
    failed++;
    console.log(
      `  FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function snapshot(patch: Partial<PageStateSnapshot> = {}): PageStateSnapshot {
  return {
    docId: "d1",
    url: "https://example.test/a",
    title: "A",
    elements: 40,
    sig: "abc",
    textLen: 1000,
    scrollY: 0,
    readyState: "complete",
    ...patch,
  };
}

/**
 * Minimal DOM good enough for the probe. Deliberately hand-rolled: the point is
 * to prove the injected source parses and returns the documented shape without
 * pulling a DOM implementation into the test tree.
 */
function fakeDom(options: {
  nodes?: Array<Record<string, unknown>>;
  href?: string;
  bodyText?: string;
  throwOnQuery?: boolean;
}) {
  const nodes = options.nodes ?? [];
  const win: Record<string, unknown> = { scrollY: 12 };
  const doc = {
    title: "Fake",
    readyState: "complete",
    body: { innerText: options.bodyText ?? "hello world" },
    querySelectorAll(): unknown[] {
      if (options.throwOnQuery) throw new Error("blocked");
      return nodes;
    },
  };
  const loc = { href: options.href ?? "https://example.test/a" };
  const run = new Function(
    "window",
    "document",
    "location",
    `return ${STATE_PROBE_SCRIPT};`,
  ) as (
    w: unknown,
    d: unknown,
    l: unknown,
  ) => PageStateSnapshot | null;
  return { win, result: run(win, doc, loc), sample: () => run(win, doc, loc) };
}

function main(): void {
  console.log("state probe script:");

  test("returns the documented shape and mints a document id", () => {
    const { win, result } = fakeDom({
      nodes: [
        { tagName: "A", id: "one", textContent: " Sign in ", value: null },
        { tagName: "BUTTON", id: "", textContent: "Buy", disabled: true },
      ],
    });
    assert(result !== null, "probe must return a sample");
    assert(result!.elements === 2, `elements should be 2, got ${result!.elements}`);
    assert(result!.url === "https://example.test/a", "url must come from location");
    assert(result!.textLen === "hello world".length, "textLen must measure body text");
    assert(result!.scrollY === 12, "scrollY must be read from the window");
    assert(/^d[a-z0-9]+$/.test(result!.docId), `docId shape: ${result!.docId}`);
    assert(win.__tauDocId === result!.docId, "docId must persist on the window");
  });

  test("same DOM hashes identically, changed label does not", () => {
    const nodes = [{ tagName: "BUTTON", id: "b", textContent: "Save" }];
    const first = fakeDom({ nodes }).result!;
    const second = fakeDom({ nodes }).result!;
    assert(first.sig === second.sig, "identical DOM must hash the same");
    const changed = fakeDom({
      nodes: [{ tagName: "BUTTON", id: "b", textContent: "Saving…" }],
    }).result!;
    assert(changed.sig !== first.sig, "a changed label must change the signature");
  });

  test("ticking a checkbox or pressing a toggle changes the signature", () => {
    const attrs = (pressed: string) => (name: string) => (name === "aria-pressed" ? pressed : null);
    const off = fakeDom({ nodes: [{ tagName: "INPUT", id: "c", checked: false }, { tagName: "BUTTON", id: "t", getAttribute: attrs("false") }] }).result!;
    const ticked = fakeDom({ nodes: [{ tagName: "INPUT", id: "c", checked: true }, { tagName: "BUTTON", id: "t", getAttribute: attrs("false") }] }).result!;
    const pressed = fakeDom({ nodes: [{ tagName: "INPUT", id: "c", checked: false }, { tagName: "BUTTON", id: "t", getAttribute: attrs("true") }] }).result!;
    assert(ticked.sig !== off.sig, "a ticked checkbox must change the signature");
    assert(pressed.sig !== off.sig, "a pressed toggle must change the signature");
  });

  test("the targeted element's own state is sampled", () => {
    const el: Record<string, unknown> = { tagName: "BUTTON", id: "t", isConnected: true, textContent: "Mute" };
    const sample = (pressed: string, connected = true) => {
      el.getAttribute = (name: string) => (name === "aria-pressed" ? pressed : null);
      el.isConnected = connected;
      const doc = { title: "", readyState: "complete", body: { innerText: "" }, querySelectorAll: () => [] };
      const win = { scrollY: 0, __tauRefState: { document: doc, idToElement: new Map([[5, el]]) } };
      const run = new Function("window", "document", "location", `return ${buildStateProbeScript(5)};`);
      return run(win, doc, { href: "https://example.test/" }) as PageStateSnapshot;
    };
    const before = sample("false");
    const after = sample("true");
    assert(typeof before.target === "string" && before.target !== after.target, "target state must be sampled and differ");
    assert(sample("true", false).target === "gone", "a target that left the page reads as gone");
  });

  test("a change only in the target's state is an effect, not a no-op", () => {
    const effect = diffEffect("click", snapshot({ target: "a|false" }), snapshot({ target: "a|true" }), 15, 30);
    assert(!effect.noop && effect.domChanged, "a toggled target must not be reported as no effect");
  });

  test("survives a page that blocks querySelectorAll", () => {
    const { result } = fakeDom({ throwOnQuery: true });
    assert(result !== null, "probe must not throw on a hostile page");
    assert(result!.elements === 0, "blocked query yields zero elements");
  });

  console.log("effect diffing:");

  test("a click that changed nothing is reported as a no-op", () => {
    const effect = diffEffect("click", snapshot(), snapshot(), 7, 90);
    assert(effect.noop, "identical before/after on a click is a no-op");
    assert(
      formatEffect(effect).includes("NO OBSERVABLE EFFECT"),
      "the receipt must say so in words",
    );
  });

  test("an observe that changed nothing is not a no-op", () => {
    const effect = diffEffect("observe", snapshot(), snapshot(), 8, 40);
    assert(!effect.noop, "read-only actions never carry a no-op verdict");
  });

  test("eval that returned a value is not a no-op", () => {
    const effect = diffEffect("eval", snapshot(), snapshot(), 9, 30, {
      producedValue: true,
    });
    assert(!effect.noop, "a returned value is itself an effect");
  });

  test("eval that returned nothing and touched nothing is a no-op", () => {
    const effect = diffEffect("eval", snapshot(), snapshot(), 10, 30, {
      producedValue: false,
    });
    assert(effect.noop, "silent eval with no DOM change must be flagged");
  });

  test("navigation reports a new document and the new url", () => {
    const effect = diffEffect(
      "navigate",
      snapshot(),
      snapshot({ docId: "d2", url: "https://example.test/b", sig: "zzz" }),
      11,
      800,
    );
    assert(effect.docChanged && effect.urlChanged, "both must be flagged");
    const text = formatEffect(effect);
    assert(text.includes("new document"), `receipt: ${text}`);
    assert(text.includes("https://example.test/b"), `receipt: ${text}`);
  });

  test("scroll alone counts as an effect for the scroll action", () => {
    const effect = diffEffect("scroll", snapshot(), snapshot({ scrollY: 400 }), 12, 20);
    assert(!effect.noop, "scrolling is what the scroll action does");
    assert(formatEffect(effect).includes("scrolled"), "receipt must mention it");
  });

  test("scroll-only clicks report the observation without inventing its cause", () => {
    // Either targeting or a page handler can scroll; the samples cannot tell.
    const effect = diffEffect("click", snapshot(), snapshot({ scrollY: 900 }), 13, 40);
    assert(effect.noop, "scroll alone is excluded from click evidence");
    const text = formatEffect(effect);
    assert(text.includes("NO OBSERVABLE EFFECT"), text);
    assert(text.includes("scroll changed; ignored for this action"), text);
    assert(!/because|only because|the reason/i.test(text), text);
  });

  test("slow unchanged actions report samples and elapsed time, not a diagnosis", () => {
    for (const ms of [0, 800, 20_800, 60_000]) {
      const effect = diffEffect("click", snapshot(), snapshot(), 6, ms);
      const text = formatEffect(effect);
      assert(effect.noop && !effect.unverified, "duration cannot change the observation");
      assert(text.includes("sampled DOM") && text.includes(`${ms}ms`), text);
      assert(!/failed|timeout|CDP|overlap|because/i.test(text), text);
    }
  });

  test("unobserved application state is not evidence of a DOM change", () => {
    const nodes = [{ tagName: "BUTTON", id: "canvas-action", textContent: "Draw" }];
    const first = fakeDom({ nodes });
    first.win.canvasDraws = 1; // Canvas/network/JS-only effects are outside the probe.
    const after = first.sample()!;
    const effect = diffEffect("click", first.result!, after, 7, 800);
    assert(effect.noop, "the probe should remain limited to its sampled fields");
    assert(formatEffect(effect).includes("sampled DOM"), "receipt must state its limit");
  });

  test("a click that scrolled AND changed the dom is a real effect", () => {
    const effect = diffEffect("click", snapshot(), snapshot({ scrollY: 900, sig: "zzz" }), 14, 40);
    assert(!effect.noop, "the dom change is the evidence");
  });

  test("a same-url in-place re-render is still a change", () => {
    const effect = diffEffect(
      "click",
      snapshot(),
      snapshot({ sig: "def", elements: 44, textLen: 1200 }),
      13,
      120,
    );
    assert(!effect.noop, "SPA updates must not read as no-ops");
    assert(
      formatEffect(effect).includes("dom changed (40→44 interactive)"),
      formatEffect(effect),
    );
  });

  test("a missing after-sample is reported as unverified, never as success", () => {
    const effect = diffEffect("click", snapshot(), null, 14, 50);
    assert(effect.unverified !== undefined, "must be marked unverified");
    assert(!effect.noop, "unverified is not the same as no-op");
    assert(formatEffect(effect).includes("unverified"), "receipt must say so");
  });

  test("a missing before-sample does not claim anything changed", () => {
    const effect = diffEffect("navigate", null, snapshot(), 1, 500);
    assert(effect.unverified !== undefined, "no baseline to compare against");
    assert(!effect.urlChanged && !effect.domChanged, "nothing may be claimed");
  });

  test("a film that stops, jumps or goes quiet is an effect; playing on is not", () => {
    const film = (patch: object) => [{ id: 1, kind: "video" as const, paused: false, volume: 100, rate: 1, at: 60, loop: false, ...patch }];
    const before = snapshot({ media: film({}), clock: 100 });
    const after = (patch: object) => diffEffect("press", before, snapshot({ media: film({ at: 61, ...patch }), clock: 101 }), 1, 0);
    assert(after({}).noop, "a film that just plays on proves nothing");
    assert(formatEffect(after({ paused: true })).includes("video stopped"), "stopped");
    assert(formatEffect(after({ volume: 0 })).includes("video muted"), "muted");
    assert(formatEffect(after({ rate: 1.25 })).includes("video speed 1.25"), "speed");
    assert(formatEffect(after({ at: 71 })).includes("video 1:00 → 1:11"), "jump");
    assert(!after({ at: 71 }).noop, "a jump is an effect");
  });

  test("selected text, a moved caret and a moved focus are effects", () => {
    const from = (patch: Partial<PageStateSnapshot>, to: Partial<PageStateSnapshot>, action = "press") => diffEffect(action, snapshot(patch), snapshot(to), 1, 0);
    assert(formatEffect(from({ marked: "0|4" }, { marked: "7|0" })).includes("text selected"), "selected");
    assert(formatEffect(from({ marked: "0|4" }, { marked: "0|5" })).includes("caret moved"), "caret");
    const drag = from({}, { marked: "12|0|12|Some words" }, "drag");
    assert(drag.noop && formatEffect(drag).includes("only text selected"), "a drag that moves nothing selects the text on its way");
    assert(formatEffect(from({ focus: 3 }, { focus: 4 })).includes("focus moved"), "focus");
    assert(from({ focus: 3 }, { focus: -2 }).noop, "a pressed button takes the focus itself");
  });

  test("what a drag holds has moved: an effect; under a click the page may just shift", () => {
    const to = (action: string, moved?: number[]) => diffEffect(action, snapshot(), snapshot({ moved }), 1, 0);
    assert(formatEffect(to("drag", [290, 0, 0, 0])).includes("the dragged element moved by 290,0px") && !to("drag", [290, 0, 0, 0]).noop, "moved");
    assert(formatEffect(to("drag", [0, 0, 104, 103])).includes("resized by 104,103px"), "resized");
    assert(to("drag").noop && to("click", [0, 40, 0, 0]).noop, "nothing moved, or the page did");
  });

  test("a new look alone is an effect, and costs no words when something else changed", () => {
    const to = (patch: Partial<PageStateSnapshot>) => diffEffect("click", snapshot(), snapshot(patch), 1, 0);
    assert(formatEffect(to({ look: "page +dark" })).includes("the look changed: page +dark") && !to({ look: "page +dark" }).noop, "named");
    assert(formatEffect(to({ look: "" })).includes("the look changed ·") && !to({ look: "" }).noop, "without words for it");
    assert(!formatEffect(to({ look: "+open", textLen: 9_999 })).includes("look"), "the page shows more than that");
    assert(to({ look: "img → 2.jpg" }).state !== to({ look: "img → 3.jpg" }).state, "the next picture is progress");
    assert(to({}).noop, "nothing");
  });

  test("a drawing proves something only when it stood still before", () => {
    const canvas = "0,0,900,600";
    const still = (pixels?: string) => diffEffect("click", snapshot({ canvas, pixels: "a" }), snapshot({ canvas, pixels }), 1, 0);
    assert(formatEffect(still("b")).includes("picture changed") && !still("b").noop, "changed");
    assert(formatEffect(still("a")).includes("NO OBSERVABLE EFFECT"), "unchanged");
    const moving = diffEffect("click", snapshot({ canvas }), snapshot({ canvas, pixels: "b" }), 1, 0);
    assert(moving.noop && formatEffect(moving).includes("a screenshot shows whether this worked"), "one that moves by itself is not compared");
  });

  test("parts that change on their own are named when nothing else changed", () => {
    const effect = diffEffect("click", snapshot({ live: true }), snapshot({ live: true }), 1, 0);
    assert(effect.noop && formatEffect(effect).includes("parts that change on their own were not compared"), "live");
    assert(diffEffect("click", snapshot({ text: "a" }), snapshot({ text: "b" }), 1, 0).noop === false, "other words of the same length");
  });

  test("another program that was asked for is an effect, and a key that nobody heard is named", () => {
    assert(diffEffect("click", snapshot(), snapshot({ asked: "zoom:1" }), 1, 0).asked === "zoom:1", "asked");
    assert(diffEffect("click", snapshot(), snapshot({ asked: "zoom:1" }), 1, 0).noop === false, "not a dead button");
    const early = diffEffect("click", snapshot({ asked: "zoom:1" }), snapshot(), 1, 0);
    assert(early.asked === "zoom:1" && early.noop, "asked for before this action");
    assert(diffEffect("press", snapshot({ keys: 2 }), snapshot({ keys: 2 }), 1, 0).unheard === true, "unheard");
    for (const [before, after] of [[2, 3], [undefined, undefined], [undefined, 2]] as const) {
      assert(!diffEffect("press", snapshot({ keys: before }), snapshot({ keys: after }), 1, 0).unheard, `${before} to ${after}`);
    }
  });

  test("equal pages have equal state strings, and new text is passed on", () => {
    const one = diffEffect("click", snapshot(), snapshot({ sig: "x", fresh: ["Saved"] }), 1, 0);
    const two = diffEffect("click", snapshot({ sig: "y" }), snapshot({ sig: "x" }), 2, 5);
    assert(one.state === two.state && one.state !== diffEffect("click", snapshot(), snapshot({ sig: "z" }), 3, 0).state, "state");
    assert(one.fresh?.[0] === "Saved", "fresh");
  });

  test("mutating classification covers acting and excludes looking", () => {
    for (const action of ["click", "fill", "eval", "navigate", "dismiss", "get"]) {
      assert(isMutatingAction(action), `${action} must be mutating`);
    }
    for (const action of ["observe", "read", "screenshot", "console", "tabs", "measure"]) {
      assert(!isMutatingAction(action), `${action} must not be mutating`);
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main();
