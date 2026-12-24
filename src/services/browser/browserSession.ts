import type { ChildProcess } from "child_process";
import { createHash } from "crypto";
import { existsSync, mkdirSync, writeFileSync } from "fs";
import { dirname, resolve as resolvePath } from "path";
import { pathToFileURL } from "url";

import { isEnvTruthy } from "../../utils/envUtils.js";
import { CdpClient, PageSilentError } from "./cdp.js";
import { FrameRouter, type FrameScope } from "./frames.js";
import { isSensitiveFlowField, type FlowFieldMetadata } from "./flowSafety.js";
import {
  BrowserExitedError,
  getBrowserProfileDir,
  launchBrowser,
  resolveExistingBrowser,
} from "./chromeLauncher.js";
import {
  diffEffect,
  buildStateProbeScript,
  isMutatingAction,
  type ActionEffect,
  type PageStateSnapshot,
  type SamplePhase,
} from "./effects.js";
import { buildExtractScript, type ExtractResult } from "./extract.js";
import type { FlowStep } from "./flows.js";
import { describeImage, type ImageMeta } from "./imageMeta.js";
import { MEASURE_SCRIPT, type MeasureResult } from "./measure.js";
import type { SpotsNow } from "./pageLooks.js";
import {
  buildPickScript,
  CANCEL_PICK_SCRIPT,
  PICK_TIMEOUT_MS,
  type PickedElement,
  type PickOutcome,
} from "./pick.js";
import {
  buildQuietScript,
  buildStirScript,
  leadsOut,
  PAGE_CONTENT_SCRIPT,
  SHOWN_WORDS_SCRIPT,
  PAGE_DOOR_JS,
  REST_SCRIPT,
  type PageFill,
  type ClickReceipt,
  type ScrollReport,
} from "./pageWatch.js";
import { brakeWords, classifyBrowserRisk } from "./riskClassifier.js";
import { maskBody } from "./secrets.js";
import { ShownPointer } from "./shownPointer.js";
import { stopsOf, strokesOf, type Spot, type Stop } from "./strokes.js";
import {
  buildWatchDomScript,
  matchEventAlerts,
  type WatchAlert,
  type WatchCondition,
  type WatchDomResult,
} from "./watch.js";
import {
  buildStealthScript,
  stealthPlatformFromUserAgent,
  detectBlocker,
  MAX_OBSERVED_ELEMENTS,
  NUDGE_SCRIPT,
  OBSERVE_SCRIPT,
  CONSENT_IN_FRAME,
  OVERLAY_DISMISS_SCRIPT,
  PAGE_TOOLS_SCRIPT,
  prunePayloadElements,
  type ClickPrepareResult,
  type InteractiveElement,
  type ObservedState,
  type PageActionResult,
  type ReadResult,
  type StateExplanation,
  type StealthPlatform,
} from "./pageScripts.js";

export interface TabInfo {
  index: number;
  targetId: string;
  url: string;
  title: string;
  active: boolean;
}

/** A list of elements as it was given, and the number its new elements began with. */
export interface SeenList {
  base: number;
  elements: ReadonlyMap<number, InteractiveElement>;
}

export interface BrowserActionOutcome {
  ok: boolean;
  error?: string;
  /** Machine-readable failure category when ok is false. */
  reason?: string;
  /** Action-specific details (navigatedTo, verified, selected, newTab, ...). */
  detail?: Record<string, unknown>;
  observation?: ObservedState;
  warnings: string[];
}

export interface ClickTarget {
  ref?: number;
  text?: string;
  nth?: number;
  x?: number;
  y?: number;
}

export type ResolvedClickTarget =
  | { kind: "ref"; ref: number }
  | { kind: "text"; text: string; nth: number }
  | { kind: "coordinates"; x: number; y: number };

/**
 * Chooses exactly one click target. Semantic targets always win over incidental
 * coordinates so a mixed payload cannot turn an approved @ref/text click into
 * a blind coordinate click.
 */
export function resolveClickTarget(
  target: ClickTarget,
): ResolvedClickTarget | null {
  if (target.ref !== undefined) {
    return { kind: "ref", ref: Number(target.ref) };
  }
  if (target.text?.trim()) {
    return {
      kind: "text",
      text: target.text,
      nth: Number(target.nth ?? 1),
    };
  }
  if (target.x !== undefined && target.y !== undefined) {
    return {
      kind: "coordinates",
      x: Number(target.x),
      y: Number(target.y),
    };
  }
  return null;
}

export interface ConsoleEntry {
  ts: number;
  /** log | info | warning | error | debug | exception */
  level: string;
  text: string;
  source?: string;
}

export interface NetworkEntry {
  ts: number;
  requestId: string;
  method: string;
  url: string;
  /** CDP resource type: Document, XHR, Fetch, Script, ... */
  type?: string;
  status?: number;
  mime?: string;
  error?: string;
  finished?: boolean;
  /** Request payload as sent, capped at POST_DATA_CAP. */
  postData?: string;
  /** A payload too large to arrive with the event; fetched on demand. */
  hasPostData?: boolean;
  /** The request for the tab's own page, not for a frame inside it. */
  main?: boolean;
  /** The document it belongs to. */
  loader?: string;
  /** The frame it was made for or by. */
  frame?: string;
  /** The page asked for it by itself, not because something was pressed or typed. */
  own?: boolean;
  /** Sent so that the page cannot read the reply (statistics), so nothing waits for it. */
  blind?: boolean;
  /** When its answer last sent something. */
  answeredAt?: number;
}

/** Answers an action can still be waiting for. Pictures, fonts, streams and beacons are not. */
const ANSWER_TYPES: ReadonlySet<string> = new Set(["Document", "XHR", "Fetch", "Script"]);
const CODE_TYPES: ReadonlySet<string> = new Set(["Script"]);
/** What a page is built from, and what it is filled with. */
const FILE_TYPES: ReadonlySet<string> = new Set(["Document", "Script", "Stylesheet"]);
const DATA_TYPES: ReadonlySet<string> = new Set(["XHR", "Fetch"]);
const BUILDING_TYPES: ReadonlySet<string> = new Set([...FILE_TYPES, ...DATA_TYPES]);
/** A page with more controls than this shows enough to go on with, whatever else is still coming. */
const FEW_CONTROLS = 40;
/** What a page listens to when it acts on the press itself, before any click. */
const PRESS_EVENTS = ["mousedown", "pointerdown", "mouseup", "pointerup", "touchstart", "touchend"];
/** What a page listens to when it wants to know about typing. */
const TYPING_EVENTS = ["input", "change", "keydown", "keypress", "keyup", "beforeinput"];
/** Still for this long after an action means the page has finished answering it. */
const QUIET_MS = 140;
/** Some pages answer a press only after a pause, and no request tells of it. */
const LATE_ANSWER_MS = 600;
/** A field that answers while one types usually waits about this long first. */
const TYPING_QUIET_MS = 380;
/** One picture that no provider has to shrink: pixels per side, and 28 px tiles in all. */
const PICTURE_SIDE = 1_568;
const PICTURE_TILES = 1_500;
/** A whole-page picture may be taller, but never past what every provider accepts. */
const FULL_PICTURE_SIDE = 2_576;

export type MouseButton = "left" | "right" | "middle";

/** How one press of the pointer is made. */
interface PressStyle {
  count?: number;
  button?: MouseButton;
  /** Held modifier keys, as CDP bits. */
  modifiers?: number;
  /** How long the button stays down. */
  holdMs?: number;
}

/** Ring-buffer cap per tab for console and network capture. */
const EVENT_BUFFER_CAP = 300;
/** Payload kept per request: far more than is shown, so masking sees whole values. */
const POST_DATA_CAP = 8_000;

export function formatConsoleEntries(
  entries: ConsoleEntry[],
  options: { level?: string; filter?: string; limit?: number },
): string {
  const levelWant = (options.level ?? "all").toLowerCase();
  const filter = options.filter?.toLowerCase();
  const matchLevel = (level: string) => {
    if (levelWant === "all") return true;
    if (levelWant === "error")
      return level === "error" || level === "exception" || level === "assert";
    if (levelWant === "warn") return level === "warning" || level === "warn";
    return level === levelWant;
  };
  const picked = entries.filter(
    (e) =>
      matchLevel(e.level) && (!filter || e.text.toLowerCase().includes(filter)),
  );
  const limit = Math.min(Math.max(options.limit ?? 30, 1), 200);
  const shown = picked.slice(-limit);
  const lines = shown.map((e) => {
    const time = new Date(e.ts).toTimeString().slice(0, 8);
    const src = e.source ? `  (${e.source})` : "";
    return `[${time}] ${e.level}: ${e.text.slice(0, 400)}${src}`;
  });
  const omitted = picked.length - shown.length;
  if (omitted > 0)
    lines.unshift(`(...${omitted} earlier matching message(s) omitted)`);
  return lines.join("\n");
}

/** The requests a network read lists: filtered, newest last, at most `limit`. */
export function selectNetworkEntries(
  entries: NetworkEntry[],
  options: { filter?: string; failedOnly?: boolean; limit?: number },
): { shown: NetworkEntry[]; omitted: number } {
  const filter = options.filter?.toLowerCase();
  const picked = entries.filter((e) => {
    if (filter && !e.url.toLowerCase().includes(filter)) return false;
    if (options.failedOnly) {
      return !!e.error || (e.status !== undefined && e.status >= 400);
    }
    return true;
  });
  const limit = Math.min(Math.max(options.limit ?? 30, 1), 200);
  const shown = picked.slice(-limit);
  return { shown, omitted: picked.length - shown.length };
}

function networkStatus(e: NetworkEntry): string {
  return e.error
    ? `FAILED(${e.error.slice(0, 60)})`
    : e.status !== undefined
      ? String(e.status)
      : e.finished
        ? "done"
        : "pending";
}

export function formatNetworkEntries(
  entries: NetworkEntry[],
  options: { filter?: string; failedOnly?: boolean; limit?: number },
): string {
  const { shown, omitted } = selectNetworkEntries(entries, options);
  const lines = shown.map((e) => {
    const type = e.type ? ` [${e.type.toLowerCase()}]` : "";
    return `${e.method} ${networkStatus(e)} ${e.url.slice(0, 200)}${type}`;
  });
  if (omitted > 0)
    lines.unshift(`(...${omitted} earlier matching request(s) omitted)`);
  return lines.join("\n");
}

/** Bodies are shown for at most this many of the listed requests, newest first. */
const BODY_REQUESTS = 3;
const RESPONSE_BODY_CHARS = 1_500;
const REQUEST_BODY_CHARS = 800;
/** Masking scans well past what is shown, so a cut never splits a credential. */
const BODY_SCAN_CHARS = 16_000;
/** A body up to this size is masked whole, so JSON is parsed before it is cut. */
const BODY_PARSE_CHARS = 262_144;
/** Resource types whose bytes are never worth reading as text. */
const BODILESS_TYPES = new Set(["image", "font", "media"]);

/** One payload or body as the model reads it: credentials masked, whitespace collapsed, cut to `max`. */
export function clipBody(text: string, max: number): string {
  const scanned = text.length <= BODY_PARSE_CHARS ? text : text.slice(0, BODY_SCAN_CHARS);
  const flat = maskBody(scanned).replace(/\s+/g, " ").trim();
  if (flat.length <= max && scanned.length === text.length) return flat;
  return `${flat.slice(0, max)} ... (${text.length} characters in all)`;
}

function isTextualMime(mime?: string): boolean {
  return /json|text|xml|javascript|ecmascript|x-www-form-urlencoded|graphql|csv|yaml|html/i.test(mime ?? "");
}

interface EvaluateResult {
  result?: {
    type?: string;
    value?: unknown;
    /** What has no JSON form: NaN, Infinity, 10n. */
    unserializableValue?: string;
    description?: string;
  };
  exceptionDetails?: {
    text?: string;
    scriptId?: string;
    stackTrace?: unknown;
    exception?: { className?: string; description?: string; value?: unknown };
  };
}

interface TargetInfo {
  targetId: string;
  type: string;
  title: string;
  url: string;
  openerId?: string;
}

export interface TabActivityProbe {
  focused: boolean;
  visible: boolean;
  url?: string;
  title?: string;
}

interface KeyEntry {
  key: string;
  code: string;
  vk: number;
  text?: string;
}

const KEY_MAP: Record<string, KeyEntry> = {
  enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  return: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", vk: 9 },
  escape: { key: "Escape", code: "Escape", vk: 27 },
  esc: { key: "Escape", code: "Escape", vk: 27 },
  backspace: { key: "Backspace", code: "Backspace", vk: 8 },
  delete: { key: "Delete", code: "Delete", vk: 46 },
  insert: { key: "Insert", code: "Insert", vk: 45 },
  space: { key: " ", code: "Space", vk: 32, text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  up: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  down: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  left: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  right: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  pageup: { key: "PageUp", code: "PageUp", vk: 33 },
  pagedown: { key: "PageDown", code: "PageDown", vk: 34 },
  home: { key: "Home", code: "Home", vk: 36 },
  end: { key: "End", code: "End", vk: 35 },
};
for (let f = 1; f <= 12; f++) {
  KEY_MAP[`f${f}`] = { key: `F${f}`, code: `F${f}`, vk: 111 + f };
}

export const SUPPORTED_KEYS = Object.keys(KEY_MAP);

/** Where the characters that are not letters or digits sit: plain, shifted, code, key number. */
const SYMBOL_KEYS: ReadonlyArray<readonly [string, string, string, number]> = [
  ["`", "~", "Backquote", 192],
  ["-", "_", "Minus", 189],
  ["=", "+", "Equal", 187],
  ["[", "{", "BracketLeft", 219],
  ["]", "}", "BracketRight", 221],
  ["\\", "|", "Backslash", 220],
  [";", ":", "Semicolon", 186],
  ["'", '"', "Quote", 222],
  [",", "<", "Comma", 188],
  [".", ">", "Period", 190],
  ["/", "?", "Slash", 191],
];
const SHIFTED_DIGITS = ")!@#$%^&*(";

/** The physical key behind a character, and whether Shift is held for it. */
function characterKey(ch: string): { code: string; vk: number; shift: boolean } {
  const upper = ch.toUpperCase();
  if (/[a-z]/i.test(ch)) return { code: `Key${upper}`, vk: upper.charCodeAt(0), shift: ch === upper };
  if (/[0-9]/.test(ch)) return { code: `Digit${ch}`, vk: ch.charCodeAt(0), shift: false };
  const digit = SHIFTED_DIGITS.indexOf(ch);
  if (digit >= 0) return { code: `Digit${digit}`, vk: 48 + digit, shift: true };
  const symbol = SYMBOL_KEYS.find(([plain, shifted]) => plain === ch || shifted === ch);
  // Any other character (é, 你) still arrives as a key press that types it.
  return symbol ? { code: symbol[2], vk: symbol[3], shift: symbol[1] === ch } : { code: "", vk: 0, shift: false };
}

/** CDP Input modifier bits. */
const MODIFIER_BITS: Record<string, number> = {
  alt: 1,
  option: 1,
  ctrl: 2,
  control: 2,
  meta: 4,
  cmd: 4,
  command: 4,
  win: 4,
  shift: 8,
};

export interface ParsedChord {
  entry: KeyEntry;
  modifiers: number;
  /** True when the main key was a named key (Enter, Space, F5, ...). */
  named?: boolean;
  /** Renderer editing command (selectAll/copy/paste/cut) for reliability. */
  commands?: string[];
}

/**
 * Parses a key spec like "Enter", "a", "Control+a", "Ctrl+Shift+ArrowRight"
 * into a CDP key event plan. Pure so it can be unit-tested. Returns an error
 * string for unsupported specs instead of throwing.
 */
export function parseChord(spec: string): ParsedChord | { error: string } {
  // A "+" at the end is the key itself: "+", "Control++".
  const plus = /(?:^|\+)\s*\+\s*$/.test(String(spec));
  const parts = String(spec)
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  if (plus) parts.push("+");
  if (parts.length === 0) return { error: "Empty key." };
  let modifiers = 0;
  const rest: string[] = [];
  for (const part of parts) {
    const bit = MODIFIER_BITS[part.toLowerCase()];
    if (
      bit !== undefined &&
      (rest.length === 0 || part !== parts[parts.length - 1])
    ) {
      modifiers |= bit;
    } else {
      rest.push(part);
    }
  }
  if (rest.length !== 1) {
    return {
      error:
        rest.length === 0
          ? `"${spec}" is only modifiers. Add a main key, e.g. "Control+a".`
          : `"${spec}" has multiple main keys. Use one main key per press.`,
    };
  }
  const main = rest[0]!;
  const named = KEY_MAP[main.toLowerCase()];
  let entry: KeyEntry;
  let wasNamed = false;
  if (named) {
    entry = named;
    wasNamed = true;
  } else if (main.length === 1) {
    const at = characterKey(main);
    const shortcut = !!(modifiers & ~8);
    // "I" and "?" are typed with Shift held, as on a keyboard.
    if (at.shift && !shortcut) modifiers |= 8;
    const ch = modifiers & 8 ? main.toUpperCase() : main;
    entry = {
      key: ch,
      code: at.code,
      vk: at.vk,
      // Ctrl/Alt/Meta chords are shortcuts, not text entry.
      ...(shortcut ? {} : { text: ch }),
    };
  } else {
    return {
      error: `Unsupported key "${main}". Use a named key (${SUPPORTED_KEYS.slice(0, 12).join(", ")}, ...), a single character, or a chord like Control+a.`,
    };
  }
  const commands: string[] = [];
  if (modifiers & 2 || modifiers & 4) {
    const cmd = { a: "selectAll", c: "copy", v: "paste", x: "cut" }[
      main.toLowerCase()
    ];
    if (cmd) commands.push(cmd);
  }
  return {
    entry,
    modifiers,
    ...(wasNamed ? { named: true } : {}),
    ...(commands.length ? { commands } : {}),
  };
}

/** Keys pressed one after another: "ArrowDown ArrowDown Enter", "Control+a Delete". */
export function parseKeySequence(spec: string): ParsedChord[] | { error: string } {
  const text = String(spec);
  // Spaces around a "+" belong to a chord ("Control + a"); any other space separates keys.
  const words = text.trim().replace(/(\S)\s*\+\s*(?=\S)/g, "$1+").split(/\s+/).filter(Boolean);
  if (words.length === 0 && text.length > 0) words.push("Space");
  if (words.length > 100) return { error: "At most 100 keys per call." };
  const keys: ParsedChord[] = [];
  for (const word of words.length ? words : [""]) {
    const parsed = parseChord(word);
    if ("error" in parsed) return parsed;
    keys.push(parsed);
  }
  return keys;
}

/** Modifier keys held during a click, e.g. "Shift" or "Control+Shift". */
export function parseModifiers(spec: string): number | { error: string } {
  let bits = 0;
  for (const part of String(spec).split(/[+\s]+/).filter(Boolean)) {
    const bit = MODIFIER_BITS[part.toLowerCase()];
    if (bit === undefined) return { error: `"${part}" cannot be held during a click. Use Shift, Control, Alt or Meta.` };
    bits |= bit;
  }
  return bits;
}

/** Left, top, right and bottom of all of them. */
function reach(spots: Spot[]): [number, number, number, number] {
  const ends: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const { x, y } of spots) {
    ends[0] = Math.min(ends[0], x);
    ends[1] = Math.min(ends[1], y);
    ends[2] = Math.max(ends[2], x);
    ends[3] = Math.max(ends[3], y);
  }
  return ends.map((n) => Math.round(n * 10) / 10) as [number, number, number, number];
}

function rnd(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

function safeJson(value: unknown, cap = 300): string {
  try {
    const s = JSON.stringify(value);
    return s === undefined
      ? String(value)
      : s.length > cap
        ? `${s.slice(0, cap)}…`
        : s;
  } catch {
    return String(value);
  }
}

function clampNumber(
  value: number,
  min: number,
  max: number,
  fallback: number,
): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(Math.max(value, min), max);
}

/**
 * How large a picture of `width` x `height` page pixels should be, as a share
 * of that size: small enough that no provider shrinks it behind our back,
 * which would move every point the model reads off it.
 */
export function pictureScale(width: number, height: number, wanted: number): number {
  const tiles = (scale: number) => Math.ceil((width * scale) / 28) * Math.ceil((height * scale) / 28);
  let scale = Math.min(wanted, PICTURE_SIDE / Math.max(width, height));
  while (scale > 0.1 && tiles(scale) > PICTURE_TILES) scale *= 0.97;
  return scale;
}

/** JavaScript that asks the page where things are, and an answer that says it. */
const ASKS_WHERE = /getBoundingClientRect|getClientRects|offset(?:Left|Top)|(?:client|page)[XY]/;
const TELLS_WHERE = /\b(?:(?:c|center|mid|pos|client|page|start|end)?_?[xy]|left|top)["'\\]*\s*[:=]\s*["'\\]*-?\d|[[,]\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*[\],]|^\W*\d+(?:\.\d+)?(?:\s*,\s*|\s+)\d+(?:\.\d+)?\W*$/i;

/** Code that is nothing but a function without a name: some browser tools want it like that. */
const FUNCTION_ONLY = /^\s*(?:async\b\s*)?(?:function\s*\(|\([^()]*\)\s*=>|[\w$]+\s*=>)/;

/** Whether code names things or waits outside of any bracket. A wrong guess only costs one more try. */
function namesAtTheTop(js: string): boolean {
  let depth = 0;
  for (const [part] of js.matchAll(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|(["'`])(?:\\[\s\S]|(?!\1)[^\\])*\1|[([{]|[)\]}]|\b(?:const|let|class|await)\b/g)) {
    if (/^[([{]$/.test(part)) depth++;
    else if (/^[)\]}]$/.test(part)) depth--;
    else if (depth === 0 && /^[a-z]/.test(part)) return true;
  }
  return false;
}

/** For waits that go on after an unanswered question, but not when the page answers nothing at all. */
function unlessSilent(error: unknown): null {
  if (error instanceof PageSilentError) throw error;
  return null;
}

/**
 * The user is asked before something is bought or deleted, going by what the
 * call and the last list say. Here neither said it.
 */
function pressesUnasked(button: string): BrowserActionOutcome {
  return {
    ok: false,
    reason: "needs_ref",
    error: `That would press "${button.slice(0, 80)}", so nothing was pressed. If you mean it, observe and click it by its ref.`,
    warnings: [],
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Turns what the model passed into a navigable URL. Scheme-less input gets
 * https://, except: local dev hosts (localhost, 127.0.0.1, [::1], 0.0.0.0)
 * get http:// because dev servers rarely speak TLS, and an existing local
 * file path becomes a file:// URL so freshly written HTML can be opened
 * directly. Pure: file existence is injected for testability.
 */
export function normalizeUrlForNavigation(
  url: string,
  fileExists: (path: string) => boolean,
): string {
  const trimmed = url.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^(file|javascript|data|about|chrome):/i.test(trimmed)) return trimmed;
  // Another program's address: https in front of it would lead to a wrong site.
  if (/^(mailto:|[a-z][a-z0-9+.-]+:\/\/)/i.test(trimmed)) return trimmed;
  if (
    /^([a-zA-Z]:[\\/]|\/|\.{1,2}[\\/])/.test(trimmed) &&
    fileExists(trimmed)
  ) {
    return pathToFileURL(resolvePath(trimmed)).href;
  }
  const host = (
    trimmed.match(/^(\[[^\]]+\]|[^/:?#]+)/)?.[1] ?? ""
  ).toLowerCase();
  if (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "0.0.0.0" ||
    host === "[::1]"
  ) {
    return `http://${trimmed}`;
  }
  return `https://${trimmed}`;
}

function normalizeUrl(url: string): string {
  return normalizeUrlForNavigation(url, existsSync);
}

function isNavigableUrl(url: string): boolean {
  return (
    /^https?:\/\//i.test(url) ||
    /^file:\/\//i.test(url) ||
    url === "about:blank"
  );
}

/** The address as the browser opens it. Throws for one that it cannot show. */
function navigableUrl(url: string): string {
  const target = normalizeUrl(url);
  if (isNavigableUrl(target)) return target;
  throw new Error(
    `The browser only navigates to http(s), file:// and about:blank URLs, not "${url}". ` +
      "A plain local path works when the file exists (it becomes a file:// URL).",
  );
}

function isRegularPage(target: TargetInfo): boolean {
  return (
    target.type === "page" &&
    !target.url.startsWith("devtools://") &&
    !target.url.startsWith("chrome-extension://")
  );
}

function createRefRegistryKey(): string {
  return (
    "tau-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2)
  );
}

function createTabActivityBindingName(): string {
  return (
    "__tauTabActivity_" +
    Date.now().toString(36) +
    "_" +
    Math.random().toString(36).slice(2)
  );
}

/**
 * Browser-side activity tracker. It reports only trusted focus/input events;
 * Node verifies focus again before changing the active CDP target. The tracker
 * owns and cleans up only its own listeners, so it cannot disturb application
 * or extension listeners on the page.
 */
export function buildTabActivityScript(bindingName: string): string {
  const binding = JSON.stringify(bindingName);
  return `
(function(){
  const bindingName = ${binding};
  const stateKey = '__tauTabActivityTracker';
  const previous = window[stateKey];
  if (previous && previous.bindingName === bindingName) return true;
  if (previous && typeof previous.cleanup === 'function') {
    try { previous.cleanup(); } catch (e) {}
  }

  const listeners = [];
  const add = (target, type, handler) => {
    target.addEventListener(type, handler, true);
    listeners.push({ target, type, handler });
  };
  const notify = (event) => {
    if (!event || event.isTrusted !== true) return;
    if (document.visibilityState !== 'visible' || !document.hasFocus()) return;
    const report = window[bindingName];
    if (typeof report !== 'function') return;
    try {
      report(JSON.stringify({ type: String(event.type || 'activity'), ts: Date.now() }));
    } catch (e) {}
  };

  for (const type of ['pointerdown', 'mousedown', 'touchstart', 'keydown']) {
    add(document, type, notify);
  }
  add(window, 'focus', notify);
  add(document, 'visibilitychange', notify);

  const state = {
    bindingName,
    cleanup() {
      for (const item of listeners) {
        try { item.target.removeEventListener(item.type, item.handler, true); } catch (e) {}
      }
    }
  };
  try {
    Object.defineProperty(window, stateKey, { configurable: true, value: state });
  } catch (e) {
    window[stateKey] = state;
  }
  return true;
})()
`;
}

/** Pure decision gate used after a tab reports human activity. */
export function shouldAdoptTabActivity(
  activeTargetId: string | undefined,
  candidateTargetId: string | undefined,
  probe: TabActivityProbe | null,
): boolean {
  return !!(
    candidateTargetId &&
    candidateTargetId !== activeTargetId &&
    probe?.focused &&
    probe.visible
  );
}

class BrowserSessionService {
  private client?: CdpClient;
  private child?: ChildProcess;
  private mode: "spawned" | "attached" = "spawned";
  /** Where the browser is reached, also after a connection to it dropped. */
  private address?: string;
  private reconnecting?: Promise<boolean>;
  /** The size that tabs were given; the browser forgets it with the connection. */
  private sizes = new Map<string, { width: number; height: number; deviceScaleFactor: number; mobile: boolean }>();
  private sessions = new Map<string, string>();
  /** Coalesces concurrent attachment attempts for the same tab. */
  private sessionPromises = new Map<string, Promise<string>>();
  /** Tabs with the full console/network/stealth setup, not just activity tracking. */
  private fullyPreparedTargets = new Set<string>();
  /** Tabs with the human-activity binding and page listener installed. */
  private activityTargets = new Set<string>();
  private activityBindingName = createTabActivityBindingName();
  private activeTargetId?: string;
  private cachedElements = new Map<number, InteractiveElement>();
  private cachedElementsTargetId?: string;
  private cachedElementsFrameId?: string;
  private frames?: FrameRouter;
  private lastKnownUrl?: string;
  /**
   * Ref ids come from session-wide, non-overlapping blocks. This keeps ids
   * disjoint across observations, tabs, and new documents while the in-page
   * registry preserves ids for DOM nodes that survive a rerender.
   */
  private nextRefBase = 0;
  private refRegistryKey = createRefRegistryKey();
  private exitHookInstalled = false;
  /** Anti-detection: injected on every new document per target. */
  private stealthScript?: string;
  private cachedUserAgent?: string;
  /** Platform identity every spoof must agree on; derived, never pinned. */
  private stealthPlatform: StealthPlatform = stealthPlatformFromUserAgent();
  private stealthTargets = new Set<string>();
  /**
   * What x/y count: the picture that was shown last, or the window itself once
   * the page has told positions. `perX` and `perY` are window pixels for each of
   * its own. A picture of the whole page or of an element does not begin in the
   * window's corner: `of` tells where it did. `look` is what the page noted then.
   */
  private picture?: { targetId: string; perX: number; perY: number; width: number; height: number; of?: { what: string; x: number; y: number }; look?: number };
  /** Counts the looks, so that the page can tell them apart. */
  private looks = 0;
  /** How far a page zoomed with two fingers is shifted under the window: the mouse counts from the window's corner, the page from its own. */
  private shifted = { x: 0, y: 0 };
  /** The automation profile this session's browser runs on. */
  private profileDir?: string;
  /** Tabs in the order they were first seen, so an index keeps meaning one tab. */
  private tabOrder: string[] = [];
  /** Tabs in the order they were last worked in. */
  private usedTabs: string[] = [];
  /** The tab that behaves as the front tab even while other windows cover it. */
  private focusTarget?: string;
  /** The tab that was told so before, while the change is under way. */
  private releasedTarget?: string;
  /** That tab is kept drawn although the browser would leave it out. */
  private casting = false;
  /** When the running action began; requests from then on belong to it. */
  private actionAt = 0;
  /** When each tab last showed another page. */
  private navigatedAt = new Map<string, number>();
  /** The page (by that time) whose content has been waited for already. */
  private shownAt = 0;
  /** How many elements the page had when it was shown before all of it was there; 0 once it is. */
  private unfinished = 0;
  /** When one of the files a tab's page is built from last began or sent something. */
  private fileAt = new Map<string, number>();
  /** The last action asked the server for something that has not come back. */
  private unanswered = false;
  /** A tab that the driven page opened after its last action was answered. */
  private openedTab?: string;
  /** The page that has had its one long wait for code. */
  private codeWaitedFor = -1;
  /** The running action does something to the page; looking at it does not. */
  private acting = false;
  /** Elements that left the last list: their refs still work, so their labels must still be known. */
  private earlierElements = new Map<number, InteractiveElement>();
  /** Set by an action that has its own proof of an effect (text arrived, a panel moved). */
  private evidence = false;
  /** Where the last press went, for an action that shows no change. */
  private lastReceipt?: string;
  /** When the running action pressed the mouse button; 0 as long as it did not. */
  private pressedAt = 0;
  /** The window of a canvas page when last seen: where, a hash of its picture, since when, and how long it ever stood still. */
  private drawing?: { place: string; pixels: string; since: number; still: number };
  /** The page asked for a file during the running action; `node` is the box that takes it. */
  private fileBox?: { node?: number; sessionId?: string };
  /** The upload action answers that question itself. */
  private uploading = false;
  /** Pages that the running action keeps from leaving for another program. */
  private doors = new Map<string, Promise<{ identifier: string } | undefined>>();
  /** Another program that the page wanted to open in a tab of its own. */
  private askedOutside?: string;
  /** The next new tab is that one: empty, and only waiting for the user's answer. */
  private outsideTab = false;
  /** A window that gives no picture is not asked again for a while. */
  private noPictureBefore = 0;
  /** Identifies the running action, so repeating it can mean "yes" to a question. */
  private actionKey = "";
  /** What the browser would carry itself during the running drag (a page's drag-and-drop, a link, a picture). */
  private dragData?: object;
  /** A yes/no question of the page that got "Cancel", until the same action comes again. */
  private question?: { key: string; text: string };
  /** A saved flow was recorded with its answers given; it is not asked again. */
  private acceptQuestions = false;
  /** Reverse of `sessions`, for routing CDP events back to their tab. */
  private sessionToTarget = new Map<string, string>();
  /** Per-tab capture of console messages + uncaught exceptions. */
  private consoleBuf = new Map<string, ConsoleEntry[]>();
  /** Per-tab capture of network requests (ordered, ring-capped). */
  private networkBuf = new Map<string, NetworkEntry[]>();
  private networkIndex = new Map<string, Map<string, NetworkEntry>>();
  /** Requests started but not yet finished/failed, per tab (settle signal). */
  private inflight = new Map<string, Set<string>>();
  /** Auto-handled JS dialogs + finished downloads, drained into warnings. */
  private sessionNotes: string[] = [];
  /** The frame that was worked in had closed when the running action came to its turn. */
  leftFrame = false;
  /** The newest list of elements, and the one that the running call was written for. */
  newestList?: SeenList;
  basis?: SeenList;
  private downloadDir?: string;
  private downloadNames = new Map<string, string>();
  /**
   * Monotonic within the process, never rewound by a reopen: it numbers action
   * receipts and mints vision tokens, both of which must stay unambiguous for
   * the whole conversation.
   */
  private stepCounter = 0;
  /** Standing watch conditions and the timestamp already reported. */
  private watchConditions: WatchCondition[] = [];
  private watchCursor = 0;
  /** Rolling record of replayable steps, oldest dropped first. */
  private recordedSteps: FlowStep[] = [];
  private recordingStartUrl?: string;
  private recordingStartsInFrame = false;
  /** Advisory per-tab ownership, so concurrent agents do not steal each other's tab. */
  private tabOwners = new Map<string, { agentId: string; label: string }>();
  /** Serializes actions so two agents cannot interleave inside one action. */
  private actionChain: Promise<unknown> = Promise.resolve();
  /** How often each failure cause has been hit, so a repeat can say more. */
  private failureStreak = new Map<string, number>();
  /** No window anyone could point in: launched headless, or attached to a headless browser. */
  private headless = false;
  /** What the person at the window sees of the mouse. */
  private readonly pointer = new ShownPointer((method, params, sessionId) =>
    this.client?.send(method, params, sessionId, 2_000).catch(() => undefined) ?? Promise.resolve());
  /**
   * Where the last read of a tab ended and the text that ended it, so reading
   * on from there can re-find its place if the page shifted in between.
   */
  private lastRead?: {
    targetId: string;
    selector: string | null;
    next: number;
    anchor: string;
  };

  isRunning(): boolean {
    return !!this.client?.isOpen;
  }

  /** Reserves the next receipt number. */
  nextStep(): number {
    this.stepCounter += 1;
    return this.stepCounter;
  }

  currentStep(): number {
    return this.stepCounter;
  }

  /**
   * One cheap sample of the page for the before/after receipt. Returns null
   * rather than throwing: a sample that cannot be taken is reported as
   * unverified, never as success.
   */
  async sampleState(targetRef?: number, phase?: SamplePhase): Promise<PageStateSnapshot | null> {
    if (!this.client?.isOpen) return null;
    try {
      const state = await this.evaluate<PageStateSnapshot | null>(
        buildStateProbeScript(targetRef, phase),
        { timeoutMs: this.client.silence(await this.getActiveSession()) ? 1_000 : 5_000 },
      );
      if (!state || typeof state.docId !== "string") return null;
      return state;
    } catch {
      return null;
    }
  }

  /**
   * A file button opens a window of the system: nobody here can answer it, and it
   * stays in the user's way. While an action runs, the browser hands over the box
   * instead. The user's own presses open the window as always.
   */
  private holdFileWindow(frameSession?: string): () => void {
    this.fileBox = undefined;
    const client = this.client;
    const pages = new Set([this.sessions.get(this.activeTargetId ?? ""), frameSession]);
    const tell = (enabled: boolean) => {
      for (const sessionId of pages) if (sessionId) void client?.send("Page.setInterceptFileChooserDialog", { enabled }, sessionId).catch(() => undefined);
    };
    tell(true);
    return () => tell(false);
  }

  /** Pages opened by the running action are watched from their first line of code on. */
  private guardDoor(sessionId: string): void {
    if (this.doors.has(sessionId)) return;
    const added = this.requireClient().send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", { source: PAGE_DOOR_JS, runImmediately: true }, sessionId);
    this.doors.set(sessionId, added.catch(() => undefined));
  }

  /** What the user opens by hand from now on is a page like any other. */
  private releaseDoors(): void {
    const client = this.client;
    for (const [sessionId, added] of this.doors) {
      void added.then((script) => script && client?.send("Page.removeScriptToEvaluateOnNewDocument", script, sessionId)).catch(() => undefined);
    }
    this.doors.clear();
  }

  private askedForFile(): { node?: number; sessionId?: string } | undefined {
    return this.fileBox;
  }

  /** Whether somebody may be looking at the window. TAU_BROWSER_POINTER turns the pointer off (0) or on in a hidden browser too (1). */
  private get watched(): boolean {
    const asked = process.env.TAU_BROWSER_POINTER;
    return asked ? isEnvTruthy(asked) : !this.headless;
  }

  /** A picture of the page as it is, without the pointer drawn over it. The clip counts the page's own pixels. */
  private async takePicture(params: Record<string, unknown>, sessionId?: string, timeoutMs?: number): Promise<{ data: string }> {
    const client = this.requireClient();
    const clip = params.clip as Record<"x" | "y" | "width" | "height" | "scale", number> | undefined;
    // The browser counts a clip in pixels of the screen, which the user's zoom makes differ from the page's.
    const zoom = (clip && (await client.send<{ cssVisualViewport?: { zoom?: number } }>("Page.getLayoutMetrics", {}, sessionId, timeoutMs)).cssVisualViewport?.zoom) || 1;
    const shown = await this.pointer.hide(sessionId);
    try {
      return await client.send<{ data: string }>(
        "Page.captureScreenshot",
        clip ? { ...params, clip: { x: clip.x * zoom, y: clip.y * zoom, width: clip.width * zoom, height: clip.height * zoom, scale: clip.scale } } : params,
        sessionId,
        timeoutMs,
      );
    } finally {
      if (shown) this.pointer.back();
    }
  }

  /** A field is filled without the mouse; whoever watches still wants to see where. */
  private async showField(ref: number): Promise<void> {
    const target = this.activeTargetId, sessionId = await this.getActiveSession();
    const { success, info } = await this.callPageTools<PageActionResult>(`rectOfRefNoScroll(${Number(ref)})`);
    if (!success || !target || target !== this.activeTargetId) return;
    const { x, y, w, h } = info as { x: number; y: number; w: number; h: number };
    const middle = { x: x + Math.min(w / 2, 60), y: y + h / 2 };
    const at = this.frames ? await this.frames.point(target, middle.x, middle.y, false) : middle;
    await this.pointer.glide(sessionId, at.x, at.y);
  }

  /**
   * What a canvas page looks like now, as a hash. It stays on this machine. The
   * whole window on purpose: a picture of a part makes a visible window flicker.
   */
  private async drawingPrint(): Promise<string | undefined> {
    if (Date.now() < this.noPictureBefore) return undefined;
    const sessionId = await this.getActiveSession();
    const shot = await this.takePicture({ format: "jpeg", quality: 20, optimizeForSpeed: true }, sessionId, 1_500).catch(() => undefined);
    if (!shot) this.noPictureBefore = Date.now() + 60_000;
    return shot ? createHash("sha1").update(shot.data).digest("hex") : undefined;
  }

  /** A drawing proves something about the coming action only if it was seen to stand still. */
  private async drawingBefore(state: PageStateSnapshot | null): Promise<void> {
    if (!state?.canvas || this.drawing?.place !== `${state.docId} ${state.canvas}`) return;
    const pixels = await this.drawingPrint();
    if (pixels && this.noteDrawing(this.drawing.place, pixels, false) >= 1_500) state.pixels = pixels;
  }

  /** How the drawing looks after an action. What this one set in motion, as a map that glides, may come to rest first. */
  private async drawingAfter(before: PageStateSnapshot | null, after: PageStateSnapshot | null, acts: boolean): Promise<void> {
    if (!after?.canvas) return;
    const place = `${after.docId} ${after.canvas}`;
    let pixels = await this.drawingPrint();
    if (before?.pixels && place === `${before.docId} ${before.canvas}`) {
      for (const start = Date.now(), was = before.pixels; pixels && pixels !== was && Date.now() - start < 1_000; ) {
        await sleep(50).catch(() => undefined);
        const next = await this.drawingPrint();
        if (next === pixels) break;
        pixels = next;
      }
    }
    after.pixels = pixels;
    if (pixels) this.noteDrawing(place, pixels, acts);
  }

  /** Remembers a drawing. Returns for how long it has been seen to stand still; one that changed by itself starts again at 0. */
  private noteDrawing(place: string, pixels: string, acted: boolean): number {
    const last = this.drawing?.place === place ? this.drawing : undefined;
    const now = Date.now(), same = last?.pixels === pixels;
    const still = last && same ? Math.max(last.still, now - last.since) : acted ? last?.still ?? 0 : 0;
    this.drawing = { place, pixels, since: last && same ? last.since : now, still };
    return still;
  }

  /** Where the last press went, when the page shows no change. */
  receipt(): string | undefined {
    return this.lastReceipt;
  }

  /** The label of what a click by position would press, from the last observation. */
  elementAtPoint(x: number, y: number): InteractiveElement | undefined {
    const at = this.pagePoint(x, y);
    return this.getCachedElements()
      .filter((el) => Math.abs(at.x - el.x) <= el.w / 2 && Math.abs(at.y - el.y) <= el.h / 2)
      .sort((a, b) => a.w * a.h - b.w * b.h)[0];
  }

  /** The page's yes/no question that repeating this exact action would accept. */
  pendingQuestion(key: string): string | undefined {
    return this.question?.key === key ? this.question.text : undefined;
  }

  answerQuestionsAsRecorded(on: boolean): void {
    this.acceptQuestions = on;
  }

  /**
   * Runs one action with a before/after sample around it, serialized against
   * every other action on this session.
   */
  async withEffect<T>(
    action: string,
    run: () => Promise<T>,
    options?: {
      producedValue?: (result: T) => boolean;
      /** Asked when its turn comes: the ref the action is aimed at. Its own state joins the before/after sample. */
      targetRef?: () => Promise<number | undefined>;
      /** Names what was asked, so the same request twice can be told from a new one. */
      key?: () => string;
      /** Looks at the page again, for an answer that came late. */
      lookAgain?: (result: T) => Promise<T>;
    },
  ): Promise<{ result: T; effect: ActionEffect }> {
    const task = this.actionChain.then(async () => {
      await this.reconnect();
      const step = this.nextStep();
      const acts = isMutatingAction(action);
      this.client?.askAgain(3_000);
      this.leftFrame = this.leaveClosedFrame();
      const targetRef = await options?.targetRef?.();
      const before = await this.sampleState(targetRef, "begin");
      if (acts) await this.drawingBefore(before);
      const startedAt = Date.now();
      this.actionAt = startedAt;
      this.evidence = false;
      this.pressedAt = 0;
      this.acting = acts;
      this.lastReceipt = undefined;
      this.actionKey = options?.key?.() ?? "";
      // Doing something else withdraws the question that was cancelled.
      if (acts && this.question && this.question.key !== this.actionKey) this.question = undefined;
      if (acts && this.openedTab && this.openedTab !== this.activeTargetId) this.sessionNotes.push("The page opened another tab after your last action; tabs lists it.");
      if (acts) this.openedTab = undefined;
      let result: T;
      let effect: ActionEffect | undefined;
      const compare = async (phase: SamplePhase) => {
        const after = await this.sampleState(targetRef, phase);
        await this.drawingAfter(before, after, acts);
        return diffEffect(action, before, after, step, Date.now() - startedAt, {
          producedValue: (options?.producedValue?.(result) ?? false) || this.evidence,
        });
      };
      const release = acts && this.client?.isOpen ? this.holdFileWindow(await this.activeRuntime().then((scope) => scope.sessionId, () => undefined)) : undefined;
      try {
        result = await run().catch(async (error: unknown) => {
          if (!(await this.reconnect())) throw error;
          // Looking is done again, a press may have counted.
          if (acts) throw new Error("The connection to the browser dropped during this step and is open again. Observe before you repeat it: it may have counted.");
          return run();
        });
        // Told "no effect" too early, a caller presses again and acts twice.
        if (options?.lookAgain && Date.now() - this.pressedAt < LATE_ANSWER_MS) {
          effect = await compare("so far");
          let late = false;
          // A tab, a file or a question is an answer that the page itself does not show,
          // and a drawing that never rests gives none, however long one looks.
          const silent = () =>
            effect!.noop && !effect!.drawingUnknown && !this.openedTab && !this.downloadNames.size && !this.question && !this.askedOutside;
          for (let left: number; silent() && (left = this.pressedAt + LATE_ANSWER_MS - Date.now()) > 0; late = true) {
            const stirred = await this.evaluate<boolean>(buildStirScript(left), { awaitPromise: true, timeoutMs: left + 1_000 }).catch(() => true);
            if (stirred) await this.waitForSettle(undefined, { maxMs: 2500 });
            effect = await compare("so far");
          }
          if (late && !effect.noop) result = await options.lookAgain(result).catch(() => result);
          if (!effect.unverified) await this.evaluate(REST_SCRIPT, { timeoutMs: 1_000 }).catch(() => undefined);
        }
      } finally {
        this.actionAt = 0;
        release?.();
        this.releaseDoors();
      }
      // Another page in the tab has wiped it off.
      if (acts && this.watched) this.pointer.back();
      effect ??= await compare("end");
      if (this.askedOutside) {
        effect.asked = this.askedOutside;
        effect.noop = false;
        this.askedOutside = undefined;
      }
      return { result, effect };
    });
    // Keep the chain alive even when this action rejects, or one failure would
    // wedge every later action on the session.
    this.actionChain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  /**
   * Advisory tab ownership. Two named subagents driving one browser will
   * otherwise silently steal each other's active tab and stale each other's
   * refs; this reports the handover instead of hiding it.
   */
  claimActiveTab(agent: { agentId: string; label: string }): string | null {
    const targetId = this.activeTargetId;
    if (!targetId) return null;
    const owner = this.tabOwners.get(targetId);
    this.tabOwners.set(targetId, agent);
    if (!owner || owner.agentId === agent.agentId) return null;
    return owner.label;
  }

  /** Registered watch conditions, in registration order. */
  watchList(): WatchCondition[] {
    return [...this.watchConditions];
  }

  watchAdd(conditions: WatchCondition[]): WatchCondition[] {
    for (const condition of conditions) {
      if (!this.watchConditions.some(existing => existing.spec === condition.spec)) {
        this.watchConditions.push(condition);
      }
    }
    // Only report what happens from now on; history belongs to console/network.
    this.watchCursor = Date.now();
    return this.watchList();
  }

  watchClear(): void {
    this.watchConditions = [];
    this.watchCursor = 0;
  }

  /**
   * Drains event conditions against the capture rings. Cheap enough to run
   * after every action, which is how alerts reach the model at all.
   */
  drainWatchAlerts(): WatchAlert[] {
    if (this.watchConditions.length === 0) return [];
    const targetId = this.activeTargetId;
    const alerts = matchEventAlerts(this.watchConditions, {
      console: (targetId && this.consoleBuf.get(targetId)) || [],
      network: (targetId && this.networkBuf.get(targetId)) || [],
      sinceTs: this.watchCursor,
    });
    if (alerts.length > 0) {
      this.watchCursor = Math.max(this.watchCursor, alerts[alerts.length - 1]!.ts);
    }
    return alerts;
  }

  /** Evaluates the DOM conditions once, now. */
  async watchCheckDom(): Promise<WatchDomResult[]> {
    const domConditions = this.watchConditions.filter(
      condition => !condition.kind.startsWith("console.") && condition.kind !== "request.failed",
    );
    if (domConditions.length === 0 || !this.client?.isOpen) return [];
    try {
      return (
        (await this.evaluate<WatchDomResult[]>(buildWatchDomScript(domConditions), {
          timeoutMs: 10_000,
        })) ?? []
      );
    } catch (error: unknown) {
      return domConditions.map(condition => ({
        spec: condition.spec,
        hit: false,
        detail: `could not be evaluated: ${error instanceof Error ? error.message : String(error)}`,
        invalid: true,
      }));
    }
  }

  /** True when a capture ring is full, so a check may have missed entries. */
  captureBufferFull(): boolean {
    const targetId = this.activeTargetId;
    if (!targetId) return false;
    return (
      (this.consoleBuf.get(targetId)?.length ?? 0) >= EVENT_BUFFER_CAP ||
      (this.networkBuf.get(targetId)?.length ?? 0) >= EVENT_BUFFER_CAP
    );
  }

  /** Appends a replayable step to the rolling recording. */
  recordStep(step: FlowStep): void {
    if (this.recordedSteps.length === 0) {
      this.recordingStartUrl = this.lastKnownUrl;
      if (this.recordingStartsInFrame && !(step.action === "frame" && !step.target)) {
        this.recordedSteps.push({ action: "frame", unreplayable: "recording began inside an iframe; return to the page and record its frame entry" });
      }
      this.recordingStartsInFrame = false;
    }
    this.recordedSteps.push(step);
    if (this.recordedSteps.length > 300) {
      this.recordedSteps.shift();
      this.recordedSteps[0] = { action: "frame", unreplayable: "recording exceeded 300 steps; clear it and record a shorter flow" };
    }
  }

  recordedFlow(): { steps: FlowStep[]; startUrl?: string } {
    return {
      steps: [...this.recordedSteps],
      ...(this.recordingStartUrl ? { startUrl: this.recordingStartUrl } : {}),
    };
  }

  clearRecording(): void {
    this.recordedSteps = [];
    this.recordingStartUrl = undefined;
    this.recordingStartsInFrame = !!this.frames?.selected(this.activeTargetId ?? "");
  }

  /** Recorded frame entries are resolved from a consistent top-document scope. */
  prepareFlowScope(): void {
    if (this.activeTargetId) this.frames?.top(this.activeTargetId);
    // A new one: whoever has seen the old list still needs its words.
    this.cachedElements = new Map();
    this.cachedElementsFrameId = undefined;
    this.lastRead = undefined;
  }

  /**
   * Target state that may help interpret an unchanged sample.
   * This does not establish the cause of a missing effect.
   */
  async explainNoEffect(ref: number): Promise<StateExplanation | null> {
    if (!this.client?.isOpen) return null;
    try {
      return await this.callPageTools<StateExplanation>(`explainState(${Number(ref)})`);
    } catch {
      return null;
    }
  }

  /** Measured facts about what actually rendered. */
  async measurePage(): Promise<MeasureResult> {
    const measured = await this.evaluate<MeasureResult>(MEASURE_SCRIPT, { timeoutMs: 20_000 });
    await this.positionsWereRead();
    return measured;
  }

  /** Structured extraction that reports where every value came from. */
  async extractData(config: {
    container?: string;
    fields: Record<string, string>;
    limit: number;
  }): Promise<ExtractResult> {
    return this.evaluate<ExtractResult>(buildExtractScript(config), {
      timeoutMs: 20_000,
    });
  }

  getCachedElement(ref: number): InteractiveElement | undefined {
    if (this.cachedElementsTargetId !== this.activeTargetId || this.cachedElementsFrameId !== this.frames?.selected(this.activeTargetId ?? "")) return undefined;
    return this.cachedElements.get(ref) ?? this.earlierElements.get(ref);
  }

  /**
   * The whole last observation of this tab, in observation order. Recording a
   * flow needs it: an element's label is only unambiguous relative to the other
   * elements that were on screen with it.
   */
  getCachedElements(): InteractiveElement[] {
    if (this.cachedElementsTargetId !== this.activeTargetId || this.cachedElementsFrameId !== this.frames?.selected(this.activeTargetId ?? "")) return [];
    return [...this.cachedElements.values()];
  }

  getLastKnownUrl(): string | undefined {
    return this.lastKnownUrl;
  }

  /**
   * Turns a point the model read off the last picture into pixels of the
   * window. Pictures are smaller than what they show, so using the numbers as
   * they are lands somewhere else. Without a picture they are the window's
   * pixels already.
   */
  private pagePoint(x: number, y: number): Spot {
    const p = this.picture;
    if (!p || p.targetId !== this.activeTargetId || x > p.width || y > p.height) return { x, y };
    return { x: Math.round(((p.of?.x ?? 0) + x * p.perX) * 100) / 100, y: Math.round(((p.of?.y ?? 0) + y * p.perY) * 100) / 100 };
  }

  /**
   * Where spots of the last look are now. The page may have moved since: then
   * they are followed, and brought back if they were on screen. `refused` is
   * the answer when that cannot be done; nothing has been pressed then.
   */
  private async whereNow(spots: Spot[], signal?: AbortSignal, scrolls = true): Promise<{ to: (at: Spot) => Spot; moved?: boolean; refused?: BrowserActionOutcome }> {
    const p = this.picture?.targetId === this.activeTargetId ? this.picture : undefined;
    const then = ({ x, y }: Spot) => this.pagePoint(x, y);
    if (!p || (!p.look && !p.of)) return { to: then };
    const asked = JSON.stringify(spots.map(then).map(({ x, y }) => [x, y]));
    const ask = (again: boolean) => this.callPageTools<SpotsNow | null>(`follow(${p.look}, ${asked}, ${scrolls}, ${again})`, { awaitPromise: true, top: true }).catch(() => null);
    let now = await ask(false);
    if (now?.show) {
      const client = this.requireClient(), sessionId = await this.getActiveSession();
      const { result } = await client.send<{ result?: { objectId?: string } }>("Runtime.evaluate", { expression: "window.__tauPageState.sought" }, sessionId);
      await client.send("DOM.scrollIntoViewIfNeeded", { objectId: result?.objectId, rect: now.show }, sessionId).catch(() => undefined);
      now = await ask(true);
    }
    const placed = (where: SpotsNow) => (spot: Spot): Spot => {
      const at = then(spot);
      return where.moved ? { x: where.x + where.kx * at.x, y: where.y + where.ky * at.y } : at;
    };
    if (now?.asleep) {
      const at = placed(now)(spots[0]!);
      await this.moveMouse(at.x, at.y, signal, 0, true);
      await sleep(120, signal).catch(() => undefined);
      now = await ask(false);
    }
    // Another page has come up since.
    if (!now && p.of) return { to: then, refused: await this.spotLost("The last screenshot does not fit this page any more.", signal) };
    if (!now) this.note("The last screenshot shows another page than this one, so x/y may be wrong here.");
    if (!now) return { to: then };
    if (now.lost) {
      const why = {
        size: "The window, or what was at that spot, has another size than when you looked, so I cannot tell where the spot is now.",
        mixed: "What lay around that spot has been arranged anew since you looked, so I cannot tell where the spot is now.",
        covered: "The page has moved since you looked, and something else lies over that spot now.",
        outside: "What was at that spot when you looked is not on screen any more, and I could not bring it back.",
        gone: "What was at that spot when you looked has gone or closed.",
      }[now.lost];
      return { to: then, refused: await this.spotLost(why, signal) };
    }
    // Something else can say a part of what was seen there, and that is not enough to buy or delete.
    if (now.unsure && classifyBrowserRisk("click", now.unsure)) return { to: then, refused: await this.spotLost("The rows at that spot have changed since you looked.", signal) };
    const { moved, inside } = now, to = placed(now);
    if (!inside && scrolls) return { to, refused: await this.showSpot(to(spots[0]!), signal) };
    if (moved && !p.of) this.note("The page has moved since you looked; x/y followed it.");
    return { to, moved };
  }

  private async pressPoint(at: Spot, signal?: AbortSignal, scrolls = true): Promise<Spot & { moved?: boolean; refused?: BrowserActionOutcome }> {
    const { to, moved, refused } = await this.whereNow([at], signal, scrolls);
    return { ...to(at), moved, refused };
  }

  /** Has the page note what stands where, for x/y that are read off this very moment. */
  private async look(whole = false): Promise<number | undefined> {
    const key = ++this.looks;
    return this.callPageTools(`look(${key}, ${whole})`, { top: true }).then(() => key, () => undefined);
  }

  /** The model itself moves the page: from now on x/y mean what is in the window at that place. */
  private movesPage(): void {
    if (this.picture && !this.picture.of) this.picture.look = undefined;
  }

  /** Tells something once, with the next answer. */
  private note(words: string): void {
    if (!this.sessionNotes.includes(words)) this.sessionNotes.push(words);
  }

  private async spotLost(why: string, signal?: AbortSignal): Promise<BrowserActionOutcome> {
    const { observation, warnings } = await this.observe(signal);
    return { ok: false, reason: "picture_outdated", error: `${why} Nothing was pressed. Take a new screenshot and use its x/y, or use a ref.`, observation, warnings };
  }

  /** The size of the window, whatever frame is being worked in. */
  private async windowNow(): Promise<{ width: number; height: number } | undefined> {
    const { result } = await this.requireClient().send<{ result?: { value?: { width: number; height: number } } }>(
      "Runtime.evaluate",
      { expression: "({ width: innerWidth, height: innerHeight })", returnByValue: true },
      await this.getActiveSession(),
    );
    return result?.value;
  }

  /** Brings a spot of a whole page's picture on screen. The model has not seen it there yet, so nothing is pressed. */
  private async showSpot(at: { x: number; y: number }, signal?: AbortSignal): Promise<BrowserActionOutcome> {
    await this.requireClient().send(
      "Runtime.evaluate",
      { expression: `window.scrollBy({ left: ${at.x} < 0 || ${at.x} >= innerWidth ? ${at.x} - innerWidth / 2 : 0, top: ${at.y} < 0 || ${at.y} >= innerHeight ? ${at.y} - innerHeight / 2 : 0, behavior: 'instant' })` },
      await this.getActiveSession(),
    );
    this.picture = undefined;
    const { observation, warnings } = await this.observe(signal);
    return {
      ok: false,
      reason: "outside_window",
      error: "That spot of the picture was not on screen, so nothing was pressed. I scrolled to it: use its ref, or take a normal screenshot and use its x/y.",
      observation,
      warnings,
    };
  }

  /**
   * The model just read positions from the page itself. Those count the
   * window's own pixels, so x/y do too until the next picture: whatever was
   * looked at last can be used as it is.
   */
  private async positionsWereRead(): Promise<void> {
    const p = this.pictureShown();
    const now = await this.windowNow().catch(() => undefined), here = this.activeTargetId;
    this.picture = now && here ? { targetId: here, perX: 1, perY: 1, ...now, look: await this.look() } : undefined;
    if (p) this.sessionNotes.push(`x/y now count the window's own pixels${p.of ? "" : ` (${Math.round(p.width * p.perX)}x${Math.round(p.height * p.perY)})`}, as these numbers do, until the next screenshot.`);
    const target = this.activeTargetId;
    const corner = target && this.frames?.selected(target) ? await this.frames.point(target, 0, 0, false).catch(() => undefined) : undefined;
    if (corner && (corner.x || corner.y)) this.sessionNotes.push(`These numbers count from the corner of the frame, x/y from the corner of the window: add ${Math.round(corner.x)} and ${Math.round(corner.y)}.`);
  }

  /** The picture x/y are read off now, when its pixels are not the window's own. */
  private pictureShown() {
    const p = this.picture;
    return p && p.targetId === this.activeTargetId && (p.of || Math.abs(p.perX - 1) > 0.01) ? p : undefined;
  }

  /** The sizes behind x/y, in words, or nothing when they count the window's own pixels. */
  pictureScaleInWords(): string | undefined {
    const p = this.pictureShown();
    return p && `${p.width}x${p.height}, for ${p.of?.what ?? "a window"} of ${Math.round(p.width * p.perX)}x${Math.round(p.height * p.perY)}`;
  }

  /** For a model that gets text in place of pictures: it reads no positions off them. */
  forgetPicture(): void {
    this.picture = undefined;
  }

  /**
   * A stale numeric ref is not safe to retry after observing because the new
   * registry may assign that number to a different element. Refresh once and
   * return the fresh observation so the caller can use its replacement ref.
   */
  /**
   * Counts identical failures so a second one can say something different.
   * Keyed by cause, not by target: the same blocker stopping two different
   * refs is the page's stacking order, which is the thing worth reporting.
   */
  private repeatedFailure(result: PageActionResult): number {
    const covering = (result as ClickPrepareResult).covering ?? "";
    const key = `${result.reason ?? "unknown"}|${covering}`;
    const seen = (this.failureStreak.get(key) ?? 0) + 1;
    this.failureStreak.set(key, seen);
    if (this.failureStreak.size > 40) {
      const oldest = this.failureStreak.keys().next().value;
      if (oldest !== undefined) this.failureStreak.delete(oldest);
    }
    return seen;
  }

  /** The open layer that has no close button wants an answer: what can be pressed in it. Undefined when it is gone. */
  private async layerWaits(observation: ObservedState): Promise<string | undefined> {
    const layer = await this.callPageTools<{ open: boolean; ids: number[] } | undefined>("unclosedLayer()").catch(() => undefined);
    if (!layer?.open) return undefined;
    const held = observation.interactive_elements.filter(({ id }) => layer.ids.includes(id));
    if (held.length === 0) return " It holds nothing to press. If it is a loading screen, wait until it is gone; otherwise press Escape.";
    const names = held.slice(0, 5).map((el) => `@${el.id} "${el.text || el.placeholder || el.icon || el.tag}"`).join(", ");
    return ` It holds ${names}${held.length > 5 ? ` and ${held.length - 5} more` : ""}: press what fits the task, then go on.`;
  }

  private async pageActionFailureOutcome(
    result: PageActionResult,
    fallbackError: string,
    signal?: AbortSignal,
  ): Promise<BrowserActionOutcome> {
    const failed: BrowserActionOutcome = {
      ok: false,
      reason: result.reason,
      error: result.error ?? fallbackError,
      warnings: [],
    };
    if (
      result.reason !== "stale_ref" &&
      result.reason !== "element_covered" &&
      result.reason !== "not_editable"
    ) {
      return failed;
    }

    try {
      const { observation, warnings } = await this.observe(signal);
      if (result.reason === "element_covered") {
        const kind = (result as ClickPrepareResult).coverageKind;
        const seen = this.repeatedFailure(result);
        // Only a dismissible layer earns the dismiss advice. Telling the model
        // to dismiss a sticky header or a z-indexed label sends it round a loop
        // that cannot terminate.
        // Never claim more than the page reported: an unclassified blocker
        // keeps the older, safe advice.
        const guidance =
          kind === "modal" && (result as ClickPrepareResult).closable === false
            ? ((await this.layerWaits(observation)) ?? " It is gone by now: retry with the refs below.")
            : kind === "modal"
            ? " I refreshed the observation below so the blocking layer and its close control have current refs. Use dismiss once, then retry using a ref from that refreshed observation."
            : kind === "frame" || kind === "list"
              ? " I refreshed the observation below."
            : kind === "fixed"
              ? " I refreshed the observation below. Scroll the page so the target sits clear of the fixed furniture, then retry by ref — dismissing will not move page chrome."
              : kind === "stacked"
                ? " I refreshed the observation below. Do not retry this target as-is and do not dismiss: nothing here is dismissible."
                : " I refreshed the observation below so the blocking layer and its close control have current refs. If it is an overlay or drawer, use dismiss once, then retry using a ref from that refreshed observation.";
        const repeat =
          seen > 1
            ? ` This is failure ${seen} with the same blocker, so it is not a targeting mistake — treat it as a real defect in the page and change approach.`
            : "";
        return {
          ok: false,
          reason: result.reason,
          error: (result.error ?? fallbackError) + guidance + repeat,
          observation,
          warnings,
        };
      }
      if (result.reason === "not_editable") {
        return {
          ok: false,
          reason: result.reason,
          error:
            (result.error ?? fallbackError) +
            " I refreshed the observation below. Fill only an input, textarea, select, or textbox ref from that observation; do not retry the same non-editable ref.",
          observation,
          warnings,
        };
      }
      const change =
        result.staleKind === "registry_missing"
          ? "The page loaded a new document"
          : result.staleKind === "unknown_ref"
            ? "That ref is not in the current observation registry"
            : result.staleKind === "rewritten"
              ? "The page has changed what stands in that row, and nothing was done"
              : "The page re-rendered and detached that element";
      return {
        ok: false,
        reason: "stale_ref",
        error: `${change}, so the old numeric ref is no longer safe to use. I refreshed the observation below; retry with the replacement @ref.`,
        observation,
        warnings,
      };
    } catch {
      return failed;
    }
  }

  async ensureStarted(options: {
    headless?: boolean;
    signal?: AbortSignal;
  }): Promise<{ launched: "already" | "spawned" | "attached"; note?: string }> {
    if (this.client?.isOpen || (await this.reconnect(options.signal))) return { launched: "already" };
    this.resetState();

    const connectPort = Number(process.env.TAU_BROWSER_CONNECT_PORT || "");
    if (Number.isInteger(connectPort) && connectPort > 0) {
      const wsUrl = await resolveExistingBrowser(connectPort, options.signal);
      this.client = await CdpClient.connect(wsUrl);
      this.address = wsUrl;
      this.mode = "attached";
      this.installClientHooks();
      await this.setupDownloads();
      await this.prepareStealth();
      await this.ensureActiveTarget();
      await this.startTabActivityTracking();
      return {
        launched: "attached",
        note: `Attached to the already-running browser on port ${connectPort} (its real profile and logins).`,
      };
    }

    let headless =
      options.headless ?? isEnvTruthy(process.env.TAU_BROWSER_HEADLESS);
    let hidden = headless ? " (headless)" : "";
    const launched = await launchBrowser({ headless, signal: options.signal }).catch((error: unknown) => {
      if (headless || options.signal?.aborted || !(error instanceof BrowserExitedError)) throw error;
      // A server or a container has no screen to open a window on.
      headless = true;
      hidden = " (headless, because no window could be opened on this machine)";
      return launchBrowser({ headless, signal: options.signal });
    });
    const child = (this.child = launched.child);
    this.profileDir = launched.profileDir;
    this.client = await CdpClient.connect(launched.wsUrl);
    this.address = launched.wsUrl;
    this.mode = "spawned";
    child.once("exit", () => {
      if (this.child === child && !this.client?.isOpen) this.resetState();
    });
    this.headless = headless;
    this.installClientHooks();
    this.installExitHook();
    await this.setupDownloads();
    await this.prepareStealth();
    await this.ensureActiveTarget();
    await this.startTabActivityTracking();
    return {
      launched: "spawned",
      note: `Launched ${launched.executable}${hidden} with an isolated automation profile${launched.second ? " of its own, because another browser window of Tau is using the usual one; logins made there are not here" : ""}.`,
    };
  }

  /** The browser is still there, whether anything is connected to it or not. */
  private get livesOn(): boolean {
    if (!this.address) return false;
    return this.mode === "attached" || (this.child?.exitCode === null && this.child.signalCode === null);
  }

  /**
   * A computer that sleeps cuts the connection, while the browser and its pages
   * live on. Then the work goes on in them where it was. Tells whether it did.
   */
  reconnect(signal?: AbortSignal): Promise<boolean> {
    if (!this.client || this.client.isOpen || !this.livesOn) return Promise.resolve(false);
    return (this.reconnecting ??= this.connectAgain(signal).finally(() => (this.reconnecting = undefined)));
  }

  private async connectAgain(signal?: AbortSignal): Promise<boolean> {
    // Of the user's own browser nobody knows whether it still runs.
    const until = Date.now() + (this.mode === "attached" ? 1_000 : 5_000);
    let client: CdpClient | undefined;
    while (!(client = await CdpClient.connect(this.address!, 2_000).catch(() => undefined))) {
      if (!this.livesOn || signal?.aborted) return false;
      if (Date.now() > until) {
        this.address = undefined;
        return false;
      }
      await sleep(100, signal).catch(() => undefined);
    }
    const tab = this.activeTargetId;
    const frames = (tab && this.frames?.wayIn(tab)) || [];
    this.forgetConnection();
    this.client = client;
    this.installClientHooks();
    await this.setupDownloads();
    await this.prepareStealth();
    this.sessionNotes.push("The connection to the browser had dropped (the computer may have slept). I connected to the same window again; refs still work.");
    if (tab && !(await this.listTabs()).some((page) => page.active)) this.tabClosed();
    await this.startTabActivityTracking(false);
    // The browser names the tabs again that pages opened before.
    this.openedTab = undefined;
    if (this.activeTargetId) {
      await this.getActiveSession();
      await this.frames!.resume(this.activeTargetId, frames);
    }
    return true;
  }

  /** The tab that is worked in; none right after it has closed. */
  get tab(): string | undefined {
    return this.activeTargetId;
  }

  private tabClosed(): void {
    this.activeTargetId = undefined;
    this.sessionNotes.push("The tab you worked in was closed; this is another one.");
  }

  /**
   * Routes downloads somewhere known and turns on progress events, so the
   * model learns "Downloaded report.csv → <path>" instead of files vanishing
   * into a profile dir. In attached mode the user's own download location is
   * left alone; we only enable the events.
   */
  private async setupDownloads(): Promise<void> {
    const client = this.client;
    if (!client) return;
    if (this.mode === "spawned") {
      const dir = resolvePath(this.profileDir ?? getBrowserProfileDir(), "downloads");
      try {
        mkdirSync(dir, { recursive: true });
        this.downloadDir = dir;
        await client.send("Browser.setDownloadBehavior", {
          behavior: "allow",
          downloadPath: dir,
          eventsEnabled: true,
        });
      } catch {
        this.downloadDir = undefined;
      }
    } else {
      await client
        .send("Browser.setDownloadBehavior", {
          behavior: "default",
          eventsEnabled: true,
        })
        .catch(() => undefined);
    }
  }

  async listTabs(): Promise<TabInfo[]> {
    const client = this.requireClient();
    const { targetInfos } = await client.send<{ targetInfos: TargetInfo[] }>(
      "Target.getTargets",
    );
    const open = targetInfos.filter(isRegularPage);
    const ids = new Set(open.map((page) => page.targetId));
    this.tabOrder = this.tabOrder.filter((id) => ids.has(id));
    this.usedTabs = this.usedTabs.filter((id) => ids.has(id));
    for (const page of open) if (!this.tabOrder.includes(page.targetId)) this.tabOrder.push(page.targetId);
    const pages = open.sort((a, b) => this.tabOrder.indexOf(a.targetId) - this.tabOrder.indexOf(b.targetId));
    return pages.map((page, index) => ({
      index,
      targetId: page.targetId,
      url: page.url,
      title: page.title,
      active: page.targetId === this.activeTargetId,
    }));
  }

  async selectTab(index: number): Promise<TabInfo[]> {
    const client = this.requireClient();
    const tabs = await this.listTabs();
    const tab = tabs[index];
    if (!tab) {
      throw new Error(
        `No tab with index ${index}. Open tabs: ${tabs.map((t) => `${t.index}: ${t.title || t.url}`).join(", ") || "none"}`,
      );
    }
    // Keep the tool's active target and the user-visible browser tab aligned.
    await client.send("Target.activateTarget", { targetId: tab.targetId });
    this.activeTargetId = tab.targetId;
    await this.getActiveSession();
    return this.listTabs();
  }

  async newTab(url?: string): Promise<void> {
    if (url) navigableUrl(url);
    const client = this.requireClient();
    const { targetId } = await client.send<{ targetId: string }>(
      "Target.createTarget",
      { url: "about:blank" },
    );
    await client.send("Target.activateTarget", { targetId });
    this.activeTargetId = targetId;
    await this.getActiveSession();
    if (url) await this.navigate(url);
  }

  async closeTab(index?: number): Promise<TabInfo[]> {
    const client = this.requireClient();
    const tabs = await this.listTabs();
    const tab = index === undefined ? tabs.find((t) => t.active) : tabs[index];
    if (!tab) {
      throw new Error(
        index === undefined
          ? "No active tab to close."
          : `No tab with index ${index}.`,
      );
    }
    // The browser answers before the tab is gone: its page may still run its last code.
    const gone = client.waitForEvent<{ targetId: string }>("Target.targetDestroyed", undefined, 3_000, (target) => target.targetId === tab.targetId);
    if (tab.active) this.activeTargetId = undefined;
    await client.send("Target.closeTarget", { targetId: tab.targetId });
    await gone;
    this.frames?.forget(tab.targetId);
    const staleSession = this.sessions.get(tab.targetId);
    if (staleSession) this.sessionToTarget.delete(staleSession);
    this.sessions.delete(tab.targetId);
    this.sessionPromises.delete(tab.targetId);
    this.fullyPreparedTargets.delete(tab.targetId);
    this.activityTargets.delete(tab.targetId);
    this.consoleBuf.delete(tab.targetId);
    this.networkBuf.delete(tab.targetId);
    this.networkIndex.delete(tab.targetId);
    this.inflight.delete(tab.targetId);
    if (!this.activeTargetId) await this.ensureActiveTarget();
    return this.listTabs();
  }

  /**
   * The next page of a site often runs in the same process, so a page whose own
   * code never ends blocks that one as well. Before leaving it, stop that code.
   */
  private async freePage(sessionId: string): Promise<void> {
    const client = this.requireClient();
    if (client.silence(sessionId) !== "busy") return;
    client.askAgain(2_000);
    await client.send("Runtime.terminateExecution", {}, sessionId, 1_000).catch(() => undefined);
    await client.send("Runtime.evaluate", { expression: "1" }, sessionId, 1_500).catch(() => undefined);
    if (client.silence(sessionId)) throw new Error("The page's own code blocks this tab and starts over when it is stopped. Open the address with new_tab, then close this tab.");
  }

  async navigate(url: string, signal?: AbortSignal): Promise<void> {
    const target = navigableUrl(url);
    const client = this.requireClient();
    const sessionId = await this.getActiveSession();
    this.actionAt ||= Date.now();
    await this.freePage(sessionId);
    this.guardDoor(sessionId);
    await Promise.race([this.doors.get(sessionId), sleep(300)]);
    const result = await client.send<{ errorText?: string; loaderId?: string }>(
      "Page.navigate",
      { url: target },
      sessionId,
    );
    if (result.errorText && result.errorText !== "net::ERR_ABORTED") {
      throw new Error(`Navigation to ${target} failed: ${result.errorText}`);
    }
    // No loader: the address is a place on the page that is already open.
    if (result.loaderId && !result.errorText && target !== "about:blank") await this.waitForContent(signal);
    await this.waitForSettle(signal, { maxMs: 1200 });
    this.unanswered = false;
    this.lastKnownUrl = target;
  }

  /** Resolves when this tab shows another page or another place on it, or after `timeoutMs`. */
  private movedOn(sessionId: string, timeoutMs: number): Promise<void> {
    const client = this.requireClient();
    return new Promise((resolve) => {
      const done = (params: { frame?: { parentId?: string } }, from?: string) => {
        if (from === sessionId && !params.frame?.parentId) end();
      };
      const end = () => {
        clearTimeout(timer);
        client.off("Page.frameNavigated", done);
        client.off("Page.navigatedWithinDocument", done);
        resolve();
      };
      const timer = setTimeout(end, timeoutMs);
      client.on("Page.frameNavigated", done);
      client.on("Page.navigatedWithinDocument", done);
    });
  }

  async goBack(signal?: AbortSignal): Promise<void> {
    const client = this.requireClient();
    const sessionId = await this.getActiveSession();
    const history = await client.send<{
      currentIndex: number;
      entries: Array<{ id: number; url: string }>;
    }>("Page.getNavigationHistory", {}, sessionId);
    if (history.currentIndex <= 0) {
      throw new Error("No earlier page in this tab’s history.");
    }
    const entry = history.entries[history.currentIndex - 1]!;
    this.actionAt ||= Date.now();
    await this.freePage(sessionId);
    const moved = this.movedOn(sessionId, 10_000);
    await client.send(
      "Page.navigateToHistoryEntry",
      { entryId: entry.id },
      sessionId,
    );
    await moved;
    await this.waitForSettle(signal);
  }

  async observe(signal?: AbortSignal): Promise<{
    observation: ObservedState;
    warnings: string[];
  }> {
    // Reserve before any await so concurrent observations cannot share a block.
    const refBase = this.nextRefBase;
    this.nextRefBase += MAX_OBSERVED_ELEMENTS;
    // The page that held a frame often goes on from where the frame ended.
    if (this.leaveClosedFrame()) await this.waitForSettle(signal, { maxMs: 1500 });
    await this.evaluate(NUDGE_SCRIPT).catch(() => undefined);
    const dismissed = await this.clearConsent(signal);
    if (dismissed && this.leaveClosedFrame()) await this.waitForSettle(signal, { maxMs: 1500 });

    const observeConfig = JSON.stringify({
      sessionKey: this.refRegistryKey,
      base: refBase,
      basis: this.basis?.base,
    });
    const see = () =>
      this.evaluate<ObservedState>(
        "window.__tauObserveConfig = " + observeConfig + ";\n" + OBSERVE_SCRIPT,
      );
    const look = () =>
      see().catch((error: unknown) => {
        if (!this.leaveClosedFrame()) throw error;
        return see();
      });
    let raw = await look().catch(() => null);
    // Nothing to press yet, or the page was replaced while looking: it is still
    // arriving. Give it what it needs, unless that has just been done, and look
    // once more.
    if (!raw?.interactive_elements?.length && (!raw || !this.halfShown) && this.pendingRequests(ANSWER_TYPES, Date.now() - 20_000).length > 0) {
      await this.waitForContent(signal, 12_000);
      raw = await look();
    }
    raw ??= await look();
    if (!raw || !Array.isArray(raw.interactive_elements)) {
      throw new Error("Could not observe the page (no DOM available yet).");
    }
    for (const element of raw.interactive_elements) {
      if (isSensitiveFlowField(element)) {
        element.sensitive = true;
        delete element.value;
      }
    }
    raw.interactive_elements = prunePayloadElements(raw.interactive_elements);
    await this.callPageTools<PageActionResult>(
      "setObservedIds(" +
        JSON.stringify(raw.interactive_elements.map((el) => el.id)) +
        ")",
    ).catch(() => undefined);
    if (dismissed) raw.dismissed = dismissed;

    if (this.cachedElementsTargetId !== this.activeTargetId) this.earlierElements.clear();
    for (const [id, element] of this.cachedElements) this.earlierElements.set(id, element);
    while (this.earlierElements.size > 2_000) this.earlierElements.delete(this.earlierElements.keys().next().value!);
    this.cachedElements = new Map(
      raw.interactive_elements.map((el) => [el.id, el]),
    );
    this.cachedElementsTargetId = this.activeTargetId;
    this.cachedElementsFrameId = this.frames?.selected(this.activeTargetId ?? "");
    this.newestList = { base: refBase, elements: this.cachedElements };
    this.lastKnownUrl = raw.url;

    const warnings: string[] = [];
    if (this.halfShown || this.pendingRequests(ANSWER_TYPES, Date.now() - 20_000).some((e) => e.main)) {
      warnings.push("The page is still loading, so more may appear. If something is missing, observe again.");
    } else if (this.unanswered || (raw.interactive_elements.length <= FEW_CONTROLS && this.lacksData)) {
      warnings.push("The page still waits for its server. Observe again before you decide that nothing happened.");
    }
    this.unanswered = false;
    const blocker = detectBlocker(raw);
    if (blocker) warnings.push(blocker.hint + (this.headless ? " This browser is hidden: close it and open it with headless: false first." : ""));
    if (raw.crossFrames) {
      warnings.push(
        `${raw.crossFrames} cross-origin iframe(s): use frame with an iframe ref to read and act inside it; frame without ref returns to the page.`,
      );
    }
    warnings.push(...this.drainSessionNotes());
    return { observation: raw, warnings };
  }

  /** Whether the frame that is being worked in was removed from its page. */
  private frameClosed(): boolean {
    return this.frames?.hasClosed(this.activeTargetId ?? "") ?? false;
  }

  /** A frame that closed, as a consent box does after its button, leaves the page that held it. */
  leaveClosedFrame(): boolean {
    if (!this.frames?.leaveClosed(this.activeTargetId ?? "")) return false;
    this.lastRead = undefined;
    this.sessionNotes.push("The iframe closed; this is the page that held it.");
    return true;
  }

  /** Accepts a cookie message that is known, and waits until it is gone. Tells what was pressed. */
  private async clearConsent(signal?: AbortSignal): Promise<string> {
    const pressed = await this.evaluate<string>(OVERLAY_DISMISS_SCRIPT).catch(() => "");
    if (pressed === CONSENT_IN_FRAME) return this.clearConsentFrame(signal);
    if (!pressed) return "";
    await this.waitForSettle(signal, { maxMs: 800 });
    if (this.frames?.selected(this.activeTargetId ?? "")) await this.awaitFrameGone(signal);
    return pressed;
  }

  /** Many sites show their cookie message in a frame of its own: answers it there and comes back. */
  private async clearConsentFrame(signal?: AbortSignal): Promise<string> {
    const frames = this.frames;
    const targetId = this.activeTargetId ?? "";
    if (!frames) return "";
    const around = frames.selected(targetId);
    let pressed = "";
    try {
      const frameId = await this.frameIdOf("window.__tauConsentFrame");
      if (!frameId) return "";
      await frames.enter(targetId, frameId);
      pressed = await this.evaluate<string>(OVERLAY_DISMISS_SCRIPT);
      if (pressed === CONSENT_IN_FRAME) pressed = "";
      if (pressed) await this.awaitFrameGone(signal);
    } catch {
      // It is still arriving; the next look finds it again.
    } finally {
      frames.back(targetId, around);
    }
    if (pressed) await this.waitForSettle(signal, { maxMs: 800 });
    return pressed;
  }

  /** A box may fade out before the page takes its frame away. */
  private async awaitFrameGone(signal?: AbortSignal): Promise<void> {
    const until = Date.now() + 1_500;
    while (!this.frameClosed() && Date.now() < until && !signal?.aborted) {
      if (!(await this.evaluate<boolean>("innerWidth > 0 && innerHeight > 0").catch(() => false))) return;
      await sleep(40, signal).catch(() => undefined);
    }
  }

  /** The frame that an iframe element, named by a page expression, holds; undefined without such an element. */
  private async frameIdOf(expression: string): Promise<string | undefined> {
    const client = this.requireClient();
    const scope = await this.activeRuntime();
    const { result } = await client.send<{ result?: { objectId?: string } }>("Runtime.evaluate", {
      expression,
      returnByValue: false,
      ...(scope.contextId !== undefined ? { contextId: scope.contextId } : {}),
    }, scope.sessionId);
    if (!result?.objectId) return undefined;
    try {
      const { node } = await client.send<{ node: { frameId?: string } }>("DOM.describeNode", { objectId: result.objectId }, scope.sessionId);
      return node.frameId ?? "";
    } finally {
      await client.send("Runtime.releaseObject", { objectId: result.objectId }, scope.sessionId).catch(() => undefined);
    }
  }

  /** Enter an observed iframe; omission always returns to the top document. */
  async switchFrame(ref?: number, signal?: AbortSignal): Promise<BrowserActionOutcome> {
    await this.getActiveSession();
    const targetId = this.activeTargetId!;
    if (!this.frames) return { ok: false, reason: "frame_unreachable", error: "Frame routing is unavailable.", warnings: [] };
    if (signal?.aborted) throw signal.reason ?? new Error("Aborted");
    if (ref === undefined) {
      this.frames.top(targetId);
    } else {
      const gate = await this.callPageTools<PageActionResult>(`frameInfo(${Number(ref)})`);
      if (!gate.success) return this.pageActionFailureOutcome(gate, "Cannot enter that iframe.", signal);
      try {
        const frameId = await this.frameIdOf(`window.__tauPageTools.byRef(${Number(ref)}).el`);
        if (frameId === undefined) return this.pageActionFailureOutcome({ success: false, reason: "stale_ref" }, "The iframe disappeared; observe again.", signal);
        if (!frameId) throw new Error("frame_unreachable: this element has no loaded frame.");
        await this.frames.enter(targetId, frameId);
      } catch (error) {
        return { ok: false, reason: "frame_unreachable", error: error instanceof Error ? error.message : "Cannot enter that iframe.", warnings: [] };
      }
    }
    this.cachedElements = new Map();
    this.lastRead = undefined;
    const { observation, warnings } = await this.observe(signal);
    return { ok: true, detail: { frame: this.frames.selected(targetId) ? "entered" : "top" }, observation, warnings };
  }

  /** Only field metadata is captured; a failed probe must never record raw typing. */
  async focusedFlowField(): Promise<FlowFieldMetadata | undefined> {
    try {
      return await this.callPageTools<FlowFieldMetadata>("focusedFieldMetadata()");
    } catch {
      return { sensitive: true };
    }
  }

  async flowFieldForRef(ref: number): Promise<FlowFieldMetadata> {
    try {
      return await this.callPageTools<FlowFieldMetadata>(`fieldMetadataOfRef(${Number(ref)})`);
    } catch {
      return { sensitive: true };
    }
  }

  /**
   * Before a press on a page that is still arriving: is its own code attached
   * yet? A press that nothing listens to is lost, and pressing again later could
   * act twice. So this waits for the element's listener, not for a time, and
   * goes on once there is one or the page is complete. Without one, the page as
   * a whole may listen or nothing ever will: a page gets 3 s for that, once.
   */
  private async awaitPageCode(ref: number | null | "cursor", kinds: string[], signal?: AbortSignal): Promise<number> {
    const start = Date.now();
    const page = this.navigatedAt.get(this.activeTargetId ?? "") ?? 0;
    let idleSince = 0;
    while (!signal?.aborted) {
      const state = await this.callPageTools<{ alone: boolean; done: boolean; age: number }>(
        `readiness(${JSON.stringify(ref)})`,
      ).catch(() => null);
      if (!state || state.alone || (state.done && state.age > 1_500)) break;
      if (await this.listensTo(ref, kinds).catch(() => true)) break;
      if (this.codeWaitedFor === page || Date.now() - start > 3_000) {
        this.codeWaitedFor = page;
        break;
      }
      if (this.pendingRequests(CODE_TYPES, start - 20_000).length > 0 || !state.done) idleSince = 0;
      else if (!idleSince) idleSince = Date.now();
      else if (Date.now() - idleSince > 250) break;
      await sleep(60, signal).catch(() => undefined);
    }
    return Date.now() - start;
  }

  /** Whether this element, or a box around it, listens to one of these events. */
  private async listensTo(ref: number | null | "cursor" | "pressed", kinds: string[]): Promise<boolean> {
    const client = this.requireClient();
    const scope = await this.activeRuntime();
    const { result } = await client.send<{ result?: { objectId?: string } }>(
      "Runtime.evaluate",
      { expression: `window.__tauPageTools.pathOf(${JSON.stringify(ref)})`, ...(scope.contextId !== undefined ? { contextId: scope.contextId } : {}) },
      scope.sessionId,
    );
    if (!result?.objectId) return true;
    try {
      const { result: nodes } = await client.send<{ result: Array<{ value?: { objectId?: string } }> }>(
        "Runtime.getProperties",
        { objectId: result.objectId, ownProperties: true },
        scope.sessionId,
      );
      const found = await Promise.all(
        nodes.flatMap(({ value }) => value?.objectId ?? []).map((objectId) =>
          client
            .send<{ listeners: Array<{ type: string }> }>("DOMDebugger.getEventListeners", { objectId }, scope.sessionId)
            .then(({ listeners }) => listeners.some(({ type }) => kinds.includes(type)))
            .catch(() => false),
        ),
      );
      return found.includes(true);
    } finally {
      await client.send("Runtime.releaseObject", { objectId: result.objectId }, scope.sessionId).catch(() => undefined);
    }
  }

  /**
   * Runs an action aimed at `ref`. A page that builds its elements anew between
   * the look and the action makes a ref stale although what it stood for is still
   * there; on a page that does so all the time no ref would ever work. So the
   * action goes on with the new one, as long as there is no doubt about it.
   */
  async onElement(
    action: string,
    ref: number | undefined,
    run: (ref?: number) => Promise<BrowserActionOutcome>,
  ): Promise<BrowserActionOutcome> {
    let at = ref;
    for (let tries = 0; ; tries++) {
      const had = this.cachedElements;
      const old = at === undefined ? undefined : had.get(at);
      const meant = at === undefined ? { ref: at } : await this.meantNow(at, /^(click|upload)$/.test(action));
      const outcome = at !== undefined && meant.ref === undefined ? await this.rewritten() : await run(meant.ref);
      // Its rows changed once more, just before the press: ask again which one is meant.
      if (outcome.reason === "row_moved" && tries < 5) continue;
      if (outcome.reason !== "stale_ref" || !old) {
        if (at !== ref) outcome.warnings.unshift(`The page had rebuilt @${ref} "${old?.text ?? ""}", so I used the new one, @${at}.`);
        else if (meant.moved) outcome.warnings.unshift(`The rows had changed since you saw @${ref}, so I used the one it stood for.`);
        return outcome;
      }
      const now = tries < 5 ? await this.sameElementNow(old, had, /^(click|upload)$/.test(action)) : undefined;
      if (now === undefined) {
        if (old.text && /^(click|hover)$/.test(action)) {
          outcome.error = `${outcome.error ?? ""} If refs keep going stale here, the page rebuilds itself all the time: use { "text": ${JSON.stringify(old.text.slice(0, 60))} } instead of a ref.`;
        }
        return outcome;
      }
      at = now;
    }
  }

  /**
   * The number that stands now for what `ref` stood for in the list the caller
   * had seen. None when that has gone. What costs money or deletes something
   * is followed only when its row says exactly what it said then.
   */
  private async meantNow(ref: number, press: boolean, timeoutMs?: number): Promise<{ ref?: number; moved?: boolean }> {
    const basis = this.basis;
    if (!basis) return { ref };
    const now = await this.callPageTools<{ ref: number | null; moved?: boolean; changed?: boolean }>(`meant(${Number(ref)}, ${basis.base})`, { timeoutMs }).catch(() => null);
    if (!now) return { ref };
    const old = now.moved && now.changed && press ? basis.elements.get(ref) ?? this.getCachedElement(ref) : undefined;
    if (now.ref === null || (old && classifyBrowserRisk("click", brakeWords(old), old.placeholder, old.aria))) return {};
    return { ref: now.ref, moved: now.moved };
  }

  /** The number under which this step is noted: that of what `ref` stood for, also when its row has moved. */
  async standsFor(ref: number): Promise<number> {
    return (await this.meantNow(ref, false, 5_000)).ref ?? ref;
  }

  private rewritten(): Promise<BrowserActionOutcome> {
    return this.pageActionFailureOutcome({ success: false, reason: "stale_ref", staleKind: "rewritten" }, "The page has changed what stands in that row.");
  }

  /**
   * The ref in the fresh list of what `old` was in the list `had`: the same kind
   * with the same words, state and address, and the only such one in both. What
   * costs money or deletes something is never decided here.
   */
  private async sameElementNow(old: InteractiveElement, had: ReadonlyMap<number, InteractiveElement>, press: boolean): Promise<number | undefined> {
    const fresh = this.cachedElements;
    if (fresh === had || !(old.text || old.aria || old.placeholder || old.icon)) return undefined;
    if (press && classifyBrowserRisk("click", brakeWords(old), old.placeholder, old.aria)) return undefined;
    const kind = (el: InteractiveElement) =>
      JSON.stringify([el.tag, el.role, el.type, el.text, el.icon, el.aria, el.placeholder, el.href, el.checked, el.pressed, el.selected, el.expanded, el.disabled, el.frame, el.repeatNote && el.id]);
    const alike = (list: ReadonlyMap<number, InteractiveElement>) => [...list.values()].filter((el) => kind(el) === kind(old));
    const [now, another] = alike(fresh);
    if (!now || another || alike(had).length !== 1) return undefined;
    return (await this.callPageTools<boolean>(`isTwin(${now.id}, ${old.id}, ${press})`).catch(() => false)) ? now.id : undefined;
  }

  async click(
    target: ClickTarget & { double?: boolean; button?: MouseButton; modifiers?: number; holdMs?: number },
    signal?: AbortSignal,
  ): Promise<BrowserActionOutcome> {
    const warnings: string[] = [];
    const selected = resolveClickTarget(target);
    if (!selected) {
      return {
        ok: false,
        reason: "invalid_target",
        error: "click needs a ref, a text, or x+y coordinates.",
        warnings,
      };
    }
    const style: PressStyle = {
      count: target.double ? 2 : 1,
      button: target.button ?? "left",
      modifiers: this.asOnThisSystem(target.modifiers ?? 0, target.button),
      holdMs: target.holdMs,
    };
    let tabsBefore: TabInfo[] = [];
    let prep: ClickPrepareResult;
    let receipt: ClickReceipt = { heard: true, delivered: true };
    const plain = style.count === 1 && style.button === "left" && !style.modifiers && !style.holdMs;

    if (selected.kind === "coordinates") {
      const at = await this.pressPoint(selected, signal);
      if (at.refused) return at.refused;
      // Whoever was asked about a button was asked about what stood there before the page moved.
      const known = at.moved ? undefined : this.elementAtPoint(selected.x, selected.y);
      tabsBefore = await this.listTabs();
      const hit = this.frames?.selected(this.activeTargetId!)
        ? null
        : await this.callPageTools<{ label?: string; tag?: string; button?: string }>(`labelAt(${at.x}, ${at.y})`).catch(() => null);
      if (classifyBrowserRisk("click", hit?.button) && !classifyBrowserRisk("click", brakeWords(known), known?.placeholder, known?.aria)) return pressesUnasked(hit!.button!);
      prep = { success: true, x: at.x, y: at.y, label: hit?.label, tag: hit?.tag };
      const { tx, ty } = await this.moveMouse(at.x, at.y, signal, 0, true);
      await this.pressMouse(tx, ty, signal, style);
      if (hit?.tag && !/^(canvas|video|embed|object)$/.test(hit.tag)) warnings.push(`That point is on ${hit.tag}${hit.label ? ` "${hit.label.slice(0, 60)}"` : ""}.`);
    } else {
      const ask = selected.kind === "ref"
        ? `prepareSteady(${selected.ref})`
        : `prepareSteady(null, ${JSON.stringify(selected.text)}, ${selected.nth})`;
      let giveUpAt = Date.now() + 5_000;
      let waited = 0;
      let misses = 0;
      // Aim, look once more, press, and check where the press went. Aiming again
      // is safe as long as nothing was pressed, so it goes on until it holds.
      for (;;) {
        prep = await this.prepared(ask, signal);
        // Found by its words, a target that was replaced meanwhile is simply looked up again.
        if (prep.reason === "stale_ref" && selected.kind === "text" && Date.now() < giveUpAt && !signal?.aborted) continue;
        if (!prep.success) return this.pageActionFailureOutcome(prep, "Could not resolve the click target.", signal);
        if (selected.kind === "text" && !classifyBrowserRisk("click", selected.text) && classifyBrowserRisk("click", prep.button)) return pressesUnasked(prep.button!);
        if (prep.early && !waited) {
          waited = 1 + (await this.awaitPageCode(null, ["click", ...PRESS_EVENTS], signal));
          giveUpAt += waited;
          this.actionAt = Date.now();
          if (waited > 1_000) warnings.push(`Waited ${(waited / 1000).toFixed(1)} s for the page's own code before pressing.`);
          // The page went on arriving meanwhile, so look where the target is now.
          if (waited > 60) continue;
        }
        tabsBefore = await this.listTabs();
        const { tx, ty } = await this.moveMouse(prep.x!, prep.y!, signal);
        const aimed = await this.callPageTools<{ on: boolean; moved?: boolean }>(`aim(${prep.x}, ${prep.y})`);
        if (aimed.moved) return { ok: false, reason: "row_moved", error: "The page keeps changing its rows, so nothing was pressed.", warnings };
        if (!aimed.on) {
          if (Date.now() < giveUpAt && !signal?.aborted) continue;
          // It is there and free whenever one looks, only the pointer never gets there in time.
          if (plain && !prep.href && !signal?.aborted) {
            receipt = { heard: true, delivered: false };
            break;
          }
          return this.pageActionFailureOutcome(
            { success: false, reason: "element_covered", error: "The target keeps moving away or something keeps sliding over it, so nothing was pressed." },
            "The target keeps moving.",
            signal,
          );
        }
        await this.pressMouse(tx, ty, signal, style);
        // No answer means the page is gone: the press opened another one.
        receipt = (await this.callPageTools<ClickReceipt>("heard()").catch(() => null)) ?? { heard: true, delivered: true };
        if (receipt.cut) {
          // Where only the click is listened to, half a press did nothing yet.
          const acted = await this.listensTo("pressed", PRESS_EVENTS).catch(() => true);
          if (!acted && Date.now() < giveUpAt && !signal?.aborted) {
            if (selected.kind === "text") continue;
            return this.pageActionFailureOutcome(
              { success: false, reason: "stale_ref", staleKind: "detached", error: "The page replaced the element during the press, so no click came of it." },
              "The element was replaced.",
              signal,
            );
          }
          warnings.push("The page replaced the element during the press; check that it counted.");
        }
        // It landed on plain page background that slid in at the last instant.
        // Missing again and again is no coincidence, though.
        if (receipt.heard && !receipt.delivered && !receipt.landedOnControl && ++misses < 3 && Date.now() < giveUpAt) continue;
        break;
      }
      const missed = receipt.heard && !receipt.delivered && !receipt.landedOnControl;
      if (plain && (!receipt.heard || (missed && !prep.href))) {
        const pressed = await this.callPageTools<PageActionResult>(`fallbackClickRef(${selected.kind === "ref" ? selected.ref : "null"})`).catch(() => null);
        if (pressed?.success) {
          receipt = { heard: true, delivered: true };
          warnings.push(missed ? "The pointer kept landing beside it, so I pressed it from inside the page." : "The browser did not pass the pointer on to the page, so I pressed it from inside the page. A window of the browser itself may lie over it (print, sign in, open a program), which only the user can close; until then use fill instead of type and press.");
        }
      }
    }
    const name = prep.label || prep.tag || "the element";
    this.lastReceipt = !receipt.delivered || receipt.cut || selected.kind === "coordinates" ? undefined
      : prep.around ? `"${name.slice(0, 60)}" lets the pointer through, so what lies around it got the press.`
      : `The press did reach "${name.slice(0, 60)}"; the page just shows nothing new. Pressing it again would act twice.`;

    // Say what it took to reach the target. Silent compensation is how a tool
    // teaches the caller that a broken page is fine.
    if (prep.recovered) {
      warnings.push(
        `The target was under fixed/sticky page furniture; I scrolled ${Math.abs(prep.scrolled ?? 0)}px to clear it before clicking.`,
      );
    }
    if (prep.offCentre) {
      warnings.push(
        "The centre of that element is covered or cut off, so I clicked an uncovered point inside it instead.",
      );
    }
    if ((prep.matches ?? 0) > 1) {
      warnings.push(
        `${prep.matches} visible controls carry that text; I used match #${selected?.kind === "text" ? selected.nth : 1}. Click by @ref when several match — text ordering is not stable across renders.`,
      );
    }

    await this.waitForSettle(signal, { maxMs: 5000 });
    if (prep.tag === "select" && selected.kind !== "coordinates") {
      const choices = await this.callPageTools<string>("choices()").catch(() => "");
      if (choices) warnings.push(`This list holds: ${choices}. Choose with fill.`);
    }

    // A click can open a new tab; follow it like a user would.
    const tabsAfter = await this.listTabs().catch(() => tabsBefore);
    const known = new Set(tabsBefore.map((t) => t.targetId));
    const newTab = tabsAfter.find((t) => !known.has(t.targetId));
    if (newTab) {
      this.activeTargetId = newTab.targetId;
      await this.getActiveSession();
      await this.waitForSettle(signal, { maxMs: 4000 });
      warnings.push(`The click opened a new tab; switched to it.`);
    }

    if (newTab) this.openedTab = undefined;
    const detail: Record<string, unknown> = {
      clicked: prep.label || prep.tag || "element",
      ...(newTab ? { newTab: true } : {}),
    };

    // A link the press never reached is opened directly. One that did get the
    // press is left alone: its own code may have acted without a visible sign,
    // and opening it as well would act twice.
    if (!newTab && prep.href && plain && !receipt.delivered && !receipt.landedOnControl) {
      await this.navigate(prep.href, signal);
      detail.navigatedTo = prep.href;
      warnings.push("The press did not reach the link, so I opened its address directly.");
    }

    const { observation, warnings: observeWarnings } =
      await this.observe(signal);
    warnings.push(...observeWarnings);
    if (!receipt.delivered && (receipt.landedOnControl || !(newTab || detail.navigatedTo))) {
      return {
        ok: false,
        reason: "missed_target",
        error: receipt.landedOnControl
          ? `The page moved at the last instant: the press landed on ${receipt.landedOn}, not on "${name.slice(0, 60)}". Check what that did before going on.`
          : `The press did not reach "${name.slice(0, 60)}", so nothing was pressed.`,
        observation,
        warnings,
      };
    }
    return { ok: true, detail, observation, warnings };
  }

  /** On a Mac, web apps take Command where others take Control, and Control+click opens the menu. */
  private asOnThisSystem(modifiers: number, button?: MouseButton): number {
    return this.onMac && modifiers & 2 && button !== "right" ? (modifiers & ~2) | 4 : modifiers;
  }

  private get onMac(): boolean {
    return /mac/i.test(this.stealthPlatform.navigator);
  }

  async fill(
    ref: number,
    value: string,
    signal?: AbortSignal,
  ): Promise<BrowserActionOutcome> {
    await this.awaitPageCode(ref, TYPING_EVENTS, signal);
    this.actionAt = Date.now();
    const result = await this.callPageTools<PageActionResult>(
      `fillRef(${Number(ref)}, ${JSON.stringify(value)})`,
    );
    if (!result.success) {
      return this.pageActionFailureOutcome(result, "Fill failed.", signal);
    }
    if (this.watched) void this.showField(ref).catch(() => undefined);
    if (result.info?.byHand) return this.fillByHand(ref, value, !result.info.terminal, signal);
    await this.settleAfterTyping(!!result.info?.late, ref, signal);
    const { observation, warnings } = await this.observe(signal);
    if (typeof result.info?.now === "string") warnings.unshift(`The field now reads "${result.info.now}", not exactly what was asked.`);
    else if (result.info?.verified === false) warnings.unshift("The field does not read back exactly what was asked.");
    return { ok: true, detail: { ...result.info }, observation, warnings };
  }

  /** Into a box that has the focus: select all, then type or delete. */
  private async fillByHand(ref: number, value: string, selectAll: boolean, signal?: AbortSignal): Promise<BrowserActionOutcome> {
    if (selectAll) {
      await this.dispatchParsedKey(parseChord(this.stealthPlatform.navigator === "MacIntel" ? "Meta+a" : "Control+a") as ParsedChord);
      // Editors learn of a new selection a moment later.
      await this.callPageTools("frameTick()", { awaitPromise: true }).catch(() => undefined);
    }
    let outcome: BrowserActionOutcome;
    if (value) outcome = await this.typeText(value, false, signal);
    else {
      await this.dispatchKey("delete");
      await this.settleAfterTyping(false, ref, signal);
      outcome = { ok: true, detail: { ref }, ...(await this.observe(signal)) };
    }
    const wrong = outcome.ok ? await this.callPageTools<{ say: string; failed?: boolean } | null>(`filledWrong(${Number(ref)}, ${JSON.stringify(value)})`).catch(() => null) : null;
    if (wrong?.failed) return { ...outcome, ok: false, reason: "not_editable", error: wrong.say };
    if (wrong) outcome.warnings.unshift(wrong.say);
    return outcome;
  }

  /**
   * After typing: a plain field is done at once. A search box or picker waits
   * a moment itself and then fetches, and may announce its list as open before
   * the answers are there; those are waited for as well.
   */
  private async settleAfterTyping(late: boolean, ref: number | null, signal?: AbortSignal): Promise<void> {
    await this.waitForSettle(signal, { maxMs: 2500, quietMs: late ? TYPING_QUIET_MS : QUIET_MS });
    if (!late) return;
    const start = Date.now();
    while (!signal?.aborted && Date.now() - start < 6_000) {
      const list = await this.callPageTools<"empty" | "words" | false>(`listPending(window.__tauPageTools.fieldOf(${ref ?? "null"}))`).catch(() => false);
      if (!list) return;
      // With nothing on its way any more, what the list shows now is all there is.
      const patience = this.askedByAction(this.actionAt, 300 + TYPING_QUIET_MS).length > 0 ? 6_000 : list === "words" ? 300 : 1_500;
      if (Date.now() - start > patience) return;
      await sleep(60, signal).catch(() => undefined);
    }
  }

  async typeText(
    text: string,
    submit: boolean,
    signal?: AbortSignal,
  ): Promise<BrowserActionOutcome> {
    const target = () =>
      this.callPageTools<{
        kind: "field" | "proxy" | "keys" | "none";
        tag?: string;
        label?: string;
        value?: number;
        late?: boolean;
        cells?: boolean;
        drawn?: boolean;
        share?: number;
      }>("typingTarget()");
    let focused = await target();
    if (focused.kind !== "none" && (await this.awaitPageCode("cursor", TYPING_EVENTS, signal)) > 60) focused = await target();
    this.actionAt = Date.now();
    const notes: string[] = [];
    if (focused.kind === "none") {
      return {
        ok: false,
        reason: "not_editable",
        error:
          "Nothing that takes text has the keyboard focus. Click the field (or the cell) first, then type.",
        warnings: [],
      };
    }
    // A grid of real cells takes a table in one piece, a drawn sheet takes it
    // key by key. Everything else gets the text at once, which editors keep
    // exactly as it is.
    if (focused.kind === "keys" || (focused.cells && /\t/.test(text))) {
      const table = /[\t\n]/.test(text.trim());
      if (!table || focused.drawn || !(await this.callPageTools<boolean>(`pasteCells(${JSON.stringify(text)})`, { awaitPromise: true }).catch(() => false))) {
        await this.typeByKeys(text, signal);
        if (/\n./.test(text)) notes.push("Entered cell by cell with Tab and Enter. Sheets differ in where Enter goes next, so check the rows with a screenshot.");
      }
      this.evidence = true;
    } else if (focused.share && text.length > focused.share && text.length < 60) {
      // The boxes of a code jump on by themselves, one key at a time.
      await this.typeByKeys(text, signal);
      this.evidence = true;
    } else {
      const client = this.requireClient();
      const sessionId = await this.getActiveSession();
      const pasted = focused.kind === "proxy" && /\n/.test(text) && (await this.callPageTools<boolean>(`pasteText(${JSON.stringify(text)})`).catch(() => false));
      if (!pasted) await client.send("Input.insertText", { text }, sessionId);
      const check = () =>
        this.callPageTools<{ length: number; arrived: boolean }>("verifyTyped()").catch((error: unknown) => {
          // A frame that closes on the last letter has taken the text.
          if (this.frameClosed()) return { length: text.length, arrived: true };
          throw error;
        });
      let typed = await check();
      for (let tries = 0; text && !typed.length && !typed.arrived && tries < 8; tries++) {
        await sleep(40, signal).catch(() => undefined);
        typed = await check();
      }
      // Some editors take the text and empty the box at once, so an empty box
      // is a failure only when the page showed no reaction at all.
      if (text && typed.length === 0 && !typed.arrived) {
        return {
          ok: false,
          reason: "not_editable",
          error:
            "The focused field did not accept the text (still empty). Click the right field before typing, or use fill with the field’s ref.",
          warnings: [],
        };
      }
      this.evidence = true;
    }
    if (submit) await this.dispatchKey("enter");
    if (submit) await this.waitForSettle(signal, { maxMs: 5000 });
    else await this.settleAfterTyping(!!focused.late, null, signal);
    const { observation, warnings } = await this.observe(signal);
    return {
      ok: true,
      detail: {
        typedInto: focused.label || focused.tag,
        length: text.length,
        submitted: submit,
      },
      observation,
      warnings: [...notes, ...warnings],
    };
  }

  /** Text as a person at a keyboard would enter it: every key down and up, Tab and Enter included. */
  private async typeByKeys(text: string, signal?: AbortSignal): Promise<void> {
    // The next cell, and the editor that its first letter opens, must be ready,
    // or a letter is lost.
    const ready = () => this.evaluate(buildQuietScript(40, 300), { awaitPromise: true, timeoutMs: 2_000 }).catch(() => undefined);
    let first = true;
    for (const ch of text.replace(/\r\n?/g, "\n")) {
      if (signal?.aborted) return;
      if (ch === "\n" || ch === "\t") {
        await this.dispatchKey(ch === "\n" ? "enter" : "tab");
        await ready();
        first = true;
        continue;
      }
      const parsed = parseChord(ch === " " ? "Space" : ch);
      if ("error" in parsed) await this.requireClient().send("Input.insertText", { text: ch }, await this.getActiveSession());
      else await this.dispatchParsedKey(parsed);
      if (first) await ready();
      first = false;
    }
  }

  async press(
    key: string,
    signal?: AbortSignal,
    holdMs = 0,
  ): Promise<BrowserActionOutcome> {
    if (this.frames?.selected(this.activeTargetId ?? "") && !(await this.evaluate<boolean>("document.hasFocus()"))) {
      return { ok: false, reason: "not_editable", error: "The selected iframe does not have keyboard focus. Click an element in that frame before pressing a key.", warnings: [] };
    }
    const keys = parseKeySequence(key);
    if ("error" in keys) {
      return {
        ok: false,
        reason: "invalid_target",
        error: keys.error,
        warnings: [],
      };
    }
    await this.awaitPageCode("cursor", TYPING_EVENTS, signal);
    if (keys.some(({ entry }) => /^(?:Page|Arrow|Home|End| )/.test(entry.key))) this.movesPage();
    this.actionAt = Date.now();
    for (const [index, parsed] of keys.entries()) {
      if (signal?.aborted) break;
      // Each key lands on what the one before it did.
      if (index) await this.evaluate(buildQuietScript(24, 200), { awaitPromise: true, timeoutMs: 2_000 }).catch(() => undefined);
      await this.dispatchParsedKey(parsed, holdMs, signal);
    }
    await this.waitForSettle(signal, { maxMs: 4000 });
    const { observation, warnings } = await this.observe(signal);
    return { ok: true, detail: { key }, observation, warnings };
  }

  /**
   * Moves the mouse over an element (by ref or text) with a human-ish path.
   * This is how hover menus, tooltips, and hover-revealed controls open —
   * the observation afterwards contains whatever appeared.
   */
  async hover(
    target: { ref?: number; text?: string; nth?: number; x?: number; y?: number },
    signal?: AbortSignal,
  ): Promise<BrowserActionOutcome> {
    let prep: ClickPrepareResult;
    if (target.ref === undefined && !target.text && target.x !== undefined && target.y !== undefined) {
      const at = await this.pressPoint({ x: target.x, y: target.y }, signal);
      if (at.refused) return at.refused;
      prep = { success: true, x: at.x, y: at.y, tag: "that point" };
    } else if (target.ref !== undefined) {
      prep = await this.prepared(`prepareRef(${Number(target.ref)})`, signal);
    } else if (target.text) {
      prep = await this.prepared(`prepareText(${JSON.stringify(target.text)}, ${Number(target.nth ?? 1)})`, signal);
    } else {
      return {
        ok: false,
        reason: "invalid_target",
        error: "hover needs a ref or a text.",
        warnings: [],
      };
    }
    if (!prep.success) {
      return this.pageActionFailureOutcome(
        prep,
        "Could not resolve the hover target.",
        signal,
      );
    }
    await this.moveMouse(prep.x!, prep.y!, signal, 0, prep.tag === "that point");
    // Tips and menus open after a delay of their own: go on once one did, and
    // give up on it only after the longest delay in common use.
    await this.waitForSettle(signal, { maxMs: 2000, quietMs: 600, answeredMs: QUIET_MS });
    const { observation, warnings } = await this.observe(signal);
    return {
      ok: true,
      detail: { hovered: prep.label || prep.tag },
      observation,
      warnings,
    };
  }

  async scroll(
    options: {
      direction?: "up" | "down" | "left" | "right" | "top" | "bottom";
      amount?: number;
      ref?: number;
    },
    signal?: AbortSignal,
  ): Promise<BrowserActionOutcome> {
    this.movesPage();
    const result =
      options.ref !== undefined && !options.direction
        ? await this.callPageTools<PageActionResult>(
            `scrollToRef(${Number(options.ref)})`,
          )
        : await this.callPageTools<PageActionResult>(
            `scrollLike(${JSON.stringify(options.direction ?? "down")}, ${options.amount ? Number(options.amount) : "undefined"}, ${options.ref ?? "null"})`,
          );
    if (!result.success) {
      return this.pageActionFailureOutcome(result, "Scroll failed.", signal);
    }
    const notes: string[] = [];
    let movedAround: (() => Promise<boolean>) | undefined;
    if (options.direction) {
      const went = result.info as unknown as ScrollReport;
      const where = went.panel ? `the panel "${went.panel}"` : "the page";
      if (went.moved) {
        this.evidence = true;
        notes.push(`Scrolled ${where} ${Math.abs(went.moved)}px; now at ${went.at} of ${went.max}.`);
      } else {
        // Maps, drawings and custom scrollers only answer the mouse wheel.
        const sessionId = await this.getActiveSession();
        const { frames, activeTargetId: target } = this;
        const point = frames && target ? await frames.point(target, went.x, went.y).catch(() => frames.middleShown(target)) : went;
        if (frames && target && frames.selected(target)) {
          // What a frame has no use for moves the page around it.
          const corner = () => frames.point(target, 0, 0, false).catch(() => undefined);
          const was = await corner();
          movedAround = async () => {
            const now = await corner();
            return !!was && !!now && Math.hypot(now.x - was.x, now.y - was.y) >= 1;
          };
        }
        const step = Number(options.amount) || 400;
        const sign = /up|left|top/.test(options.direction) ? -1 : 1;
        const sideways = /left|right/.test(options.direction);
        if (this.watched) void this.pointer.glide(sessionId, point.x, point.y);
        await this.findShift(sessionId);
        await this.mouse(sessionId, "mouseMoved", point.x, point.y);
        await this.mouse(sessionId, "mouseWheel", point.x, point.y, { deltaX: sideways ? sign * step : 0, deltaY: sideways ? 0 : sign * step });
        notes.push(went.max > 0 ? `Already at the ${sign < 0 ? "start" : "end"} of ${where}; turned the mouse wheel there as well.` : "Nothing here scrolls, so I turned the mouse wheel over it.");
      }
    }
    await this.waitForSettle(signal, { maxMs: 1200 });
    if (await movedAround?.()) {
      this.evidence = true;
      notes.push("The page around this frame moved.");
    }
    const { observation, warnings } = await this.observe(signal);
    return { ok: true, detail: { ...result.info }, observation, warnings: [...notes, ...warnings] };
  }

  /**
   * Closes the topmost modal/dialog/drawer/popup: clicks its close control, or
   * falls back to the Escape key when the overlay has no obvious close button.
   * The clean way out of a QuickView/lightbox — replaces the coordinate-bashing
   * the model resorts to when a click reports element_covered.
   */
  async dismissOverlay(signal?: AbortSignal): Promise<BrowserActionOutcome> {
    const result = await this.callPageTools<PageActionResult>(
      "dismissTopOverlay()",
    );
    if (!result.success && result.reason === "no_close_button") {
      await this.dispatchKey("escape");
      await this.waitForSettle(signal, { maxMs: 1200 });
      const { observation, warnings } = await this.observe(signal);
      const stays = await this.layerWaits(observation);
      return {
        ok: true,
        detail: { method: "escape" },
        observation,
        warnings: [
          ...warnings,
          stays ? `The layer has no close button and the Escape key did not close it.${stays}` : "The layer has no close button; the Escape key closed it.",
        ],
      };
    }
    if (!result.success) {
      const { observation, warnings } = await this.observe(signal);
      return {
        ok: false,
        reason: result.reason,
        error: result.error ?? "Nothing to dismiss.",
        observation,
        warnings,
      };
    }
    await this.waitForSettle(signal, { maxMs: 1500 });
    const { observation, warnings } = await this.observe(signal);
    return { ok: true, detail: { ...result.info }, observation, warnings };
  }

  async waitAction(
    options: {
      ms?: number;
      selector?: string;
      text?: string;
      gone?: boolean;
      timeoutMs?: number;
    },
    signal?: AbortSignal,
  ): Promise<BrowserActionOutcome> {
    if (options.selector || options.text) {
      const timeout = Math.min(options.timeoutMs ?? 5000, 30_000);
      const result = await this.callPageTools<PageActionResult>(
        `waitForCondition(${JSON.stringify(options.selector ?? null)}, ${JSON.stringify(options.text ?? null)}, ${options.gone ? "true" : "false"}, ${timeout})`,
        { awaitPromise: true, timeoutMs: timeout + 5000 },
      );
      if (!result.success) {
        return {
          ok: false,
          reason: result.reason ?? "timeout",
          error: result.error ?? "Wait timed out.",
          warnings: [],
        };
      }
    } else {
      await sleep(Math.min(options.ms ?? 1000, 30_000), signal);
    }
    const { observation, warnings } = await this.observe(signal);
    return { ok: true, observation, warnings };
  }

  /**
   * Extracts the rendered page (or a selector within it) as compact markdown.
   * This is the model's reading channel — articles, docs, search results —
   * with offset/maxChars pagination for long pages.
   */
  async readPage(options: {
    selector?: string;
    offset?: number;
    maxChars?: number;
  }): Promise<ReadResult> {
    const maxChars = clampNumber(Number(options.maxChars), 500, 30_000, 6_000);
    const offset = Math.max(0, Number(options.offset) || 0);
    const selector = options.selector ?? null;
    // Reading on from exactly where the last read of this tab ended: hand the
    // page the text that ended it, so a shift in between is caught.
    const previous = this.lastRead;
    const anchor =
      previous &&
      offset > 0 &&
      previous.next === offset &&
      previous.targetId === this.activeTargetId &&
      previous.selector === selector
        ? previous.anchor
        : null;
    const result = await this.callPageTools<ReadResult>(
      `readPage(${JSON.stringify(selector)}, ${offset}, ${maxChars}, ${JSON.stringify(anchor)})`,
      { timeoutMs: 25_000 },
    );
    if (result?.url) this.lastKnownUrl = result.url;
    const targetId = this.activeTargetId;
    this.lastRead =
      result?.success && !result.stale && result.content && targetId
        ? {
            targetId,
            selector,
            next: (result.offset ?? 0) + result.content.length,
            anchor: result.content.slice(-64),
          }
        : undefined;
    return result ?? { success: false, error: "Read produced no result." };
  }

  /**
   * Sets local files on a file input resolved from @ref (the input itself, its
   * label, a descendant, or one in the same form). Files must exist locally.
   */
  async upload(
    ref: number,
    files: string[],
    signal?: AbortSignal,
  ): Promise<BrowserActionOutcome> {
    const resolved = files.map((f) => resolvePath(f));
    const missing = resolved.filter((f) => !existsSync(f));
    if (missing.length > 0) {
      return {
        ok: false,
        reason: "no_match",
        error: `File(s) not found on disk: ${missing.join(", ")}`,
        warnings: [],
      };
    }
    const gate = await this.callPageTools<PageActionResult>(
      `resolveFileInput(${Number(ref)})`,
    );
    if (!gate.success && gate.reason === "no_match") return this.uploadThrough(ref, resolved, signal);
    if (!gate.success) {
      return this.pageActionFailureOutcome(
        gate,
        "Could not resolve a file input.",
        signal,
      );
    }
    const client = this.requireClient();
    const scope = await this.activeRuntime();
    const sessionId = scope.sessionId;
    await client.send("DOM.enable", {}, sessionId).catch(() => undefined);
    const evaluated = await client.send<{
      result?: { objectId?: string };
    }>(
      "Runtime.evaluate",
      { expression: "window.__tauUploadInput", returnByValue: false, ...(scope.contextId !== undefined ? { contextId: scope.contextId } : {}) },
      sessionId,
    );
    const objectId = evaluated.result?.objectId;
    if (!objectId) {
      return this.pageActionFailureOutcome(
        {
          success: false,
          reason: "stale_ref",
          staleKind: "detached",
          error: "The file input vanished before files could be set.",
        },
        "The file input vanished before files could be set.",
        signal,
      );
    }
    await client.send(
      "DOM.setFileInputFiles",
      { files: resolved, objectId },
      sessionId,
    );
    await this.evaluate("delete window.__tauUploadInput").catch(
      () => undefined,
    );
    await this.waitForSettle(signal, { maxMs: 2500 });
    const { observation, warnings } = await this.observe(signal);
    return {
      ok: true,
      detail: { files: resolved, ...gate.info },
      observation,
      warnings,
    };
  }

  /** Most pages hide the file box, or make it when a button is pressed. So press that, and fill the box it asks with. */
  private async uploadThrough(ref: number, files: string[], signal?: AbortSignal): Promise<BrowserActionOutcome> {
    this.uploading = true;
    const pressed = await this.click({ ref }, signal).finally(() => {
      this.uploading = false;
    });
    if (!pressed.ok) return pressed;
    const box = this.askedForFile();
    if (box?.node === undefined) {
      return {
        ...pressed,
        ok: false,
        reason: "no_match",
        error: box
          ? "The page asks for the file through a window that this tool cannot fill. Ask the user to choose the file."
          : "I pressed it, and it did not ask for a file. If it opened a menu, use upload on the entry that takes files.",
      };
    }
    await this.requireClient().send("DOM.setFileInputFiles", { files, backendNodeId: box.node }, box.sessionId);
    await this.waitForSettle(signal, { maxMs: 2500 });
    const { observation, warnings } = await this.observe(signal);
    return { ok: true, detail: { files }, observation, warnings: [...pressed.warnings, ...warnings] };
  }

  /**
   * Drags @fromRef onto @toRef: real mouse drag first, with real drag-and-drop
   * where the browser starts one; when neither did anything visible, replays it
   * as an HTML5 DnD event sequence, for lists that only listen to those events.
   */
  async drag(
    from: number | Spot,
    onto: number | Spot,
    signal?: AbortSignal,
  ): Promise<BrowserActionOutcome> {
    const warnings: string[] = [];
    for (const end of ["from", "onto"] as const) {
      const ref = end === "from" ? from : onto;
      if (typeof ref !== "number") continue;
      const now = await this.meantNow(ref, false);
      if (now.ref === undefined) return this.rewritten();
      if (end === "from") from = now.ref;
      else onto = now.ref;
    }
    const fromRef = typeof from === "number" ? from : undefined;
    const toRef = typeof onto === "number" ? onto : undefined;
    const start = typeof from === "number" ? undefined : await this.pressPoint(from, signal);
    if (start?.refused) return start.refused;
    const goalNow = async () => (typeof onto === "number" ? undefined : this.pressPoint(onto, signal, false));
    let goal = await goalNow();
    if (goal?.refused) return goal.refused;
    const inFrame = !!this.frames?.selected(this.activeTargetId!);
    const source: ClickPrepareResult = typeof from === "number"
      ? await this.prepared(`prepareDrag(${Number(from)}, ${goal ? (inFrame ? null : `[${goal.x}, ${goal.y}]`) : Number(onto)})`, signal)
      : { success: true, tag: "point", x: start!.x, y: start!.y };
    if (!source.success) {
      const failed = await this.pageActionFailureOutcome(
        source,
        "Bad drag source.",
        signal,
      );
      failed.warnings.unshift(...warnings);
      return failed;
    }
    // Target rect WITHOUT scrolling: scrolling the target into view now would
    // move the just-centered source.
    if (fromRef !== undefined) goal = await goalNow();
    if (goal?.refused) return goal.refused;
    const to: PageActionResult = goal
      ? { success: true, info: { x: goal.x, y: goal.y, w: 0, h: 0 } }
      : await this.callPageTools<PageActionResult>(`rectOfRefNoScroll(${Number(toRef)})`);
    if (!to.success) {
      const failed = await this.pageActionFailureOutcome(
        to,
        "Bad drag target.",
        signal,
      );
      failed.warnings.unshift(...warnings);
      return failed;
    }
    if (start && goal) {
      const known = start.moved ? undefined : this.elementAtPoint((from as Spot).x, (from as Spot).y);
      const risky = await this.riskyPress([[start, goal]]);
      if (risky && !classifyBrowserRisk("click", brakeWords(known), known?.placeholder, known?.aria)) return pressesUnasked(risky);
    }
    // A spot counts the pixels of the window, an element those of the frame that is being worked in.
    type Part = [left: number, top: number, right: number, bottom: number];
    const shown = await this.callPageTools<Part>("shownPart()", { top: !!goal }).catch(() => null);
    const info = to.info as { x: number; y: number; w: number; h: number };
    const tx = Math.round(info.x + info.w / 2);
    const ty = Math.round(info.y + info.h / 2);
    // On screen, or as near to it as the window goes.
    const within = ({ x, y }: Spot, part: Part | null): Spot => part
      ? { x: Math.min(Math.max(x, part[0] + 8), part[2] - 8), y: Math.min(Math.max(y, part[1] + 8), part[3] - 8) }
      : { x, y };
    const outside = (at: Spot, part: Part | null) => within(at, part).x !== at.x || within(at, part).y !== at.y;
    const bring = outside({ x: tx, y: ty }, shown) || (!goal && !(await this.frameShows(tx, ty)))
      ? async (): Promise<Spot> => {
          const at = await this.callPageTools<(Spot & { shown: Part }) | null>(`bringGoal(${goal ? (inFrame ? null : `[${tx}, ${ty}]`) : Number(toRef)})`, { awaitPromise: true }).catch(() => null) ?? { x: tx, y: ty, shown };
          if (outside(at, at.shown)) {
            warnings.push(
              "The drag target is partly off-screen; dragged toward its direction (clamped to the viewport edge). If the drop missed, scroll so both elements are visible and retry.",
            );
          }
          const there = within(at, at.shown);
          if (!goal) await this.frameShows(there.x, there.y, 500);
          return there;
        }
      : undefined;
    const before = await this.sampleState(fromRef);
    const dropped = await this.realDrag(source.x!, source.y!, tx, ty, signal, fromRef === undefined, goal !== undefined, undefined, bring);
    await this.waitForSettle(signal, { maxMs: 2500 });
    const after = await this.sampleState(fromRef);
    let method = "mouse";
    // A list put in another order has the same number of elements, so what
    // counts is any change at all; otherwise it would be moved twice. After a
    // real drop the page has had its events already.
    if (!dropped && fromRef !== undefined && toRef !== undefined && !this.evidence && before && after && diffEffect("drag", before, after, 0, 0).noop) {
      const synthetic = await this.callPageTools<PageActionResult>(
        `syntheticDrag(${Number(fromRef)}, ${Number(toRef)})`,
      ).catch(() => null);
      if (synthetic?.success) {
        method = "html5-synthetic";
        warnings.push(
          "The mouse drag had no visible effect, so an HTML5 drag-and-drop event sequence was dispatched as fallback. Verify the result in the observation.",
        );
        await this.waitForSettle(signal, { maxMs: 2000 });
      }
    }
    const { observation, warnings: observeWarnings } =
      await this.observe(signal);
    warnings.push(...observeWarnings);
    return {
      ok: true,
      detail: { dragged: source.label || source.tag || "element", method },
      observation,
      warnings,
    };
  }

  /** Going down and coming up on the same button is a click: the first that buys or deletes something. */
  private async riskyPress(ways: Array<[from: Spot, to: Spot]>): Promise<string | undefined> {
    if (this.frames?.selected(this.activeTargetId!)) return undefined;
    const pressed = await this.callPageTools<string[]>(`pressedBetween(${JSON.stringify(ways)})`).catch(() => []);
    return pressed.find((name) => classifyBrowserRisk("click", name));
  }

  /**
   * Draws with the held mouse, one stroke after the other. The path counts the
   * same pixels as x/y, and nothing is pressed unless all of it is on screen.
   */
  async draw(path: string, ref: number | undefined, signal?: AbortSignal): Promise<BrowserActionOutcome & { strokes?: number }> {
    const refuse = (error: string): BrowserActionOutcome => ({ ok: false, reason: "invalid_path", error: `${error} Nothing was drawn.`, warnings: [] });
    const picture = this.picture?.targetId === this.activeTargetId ? this.picture : undefined;
    const read = strokesOf(path, 0.4 / (picture?.perX ?? 1));
    if ("error" in read) return refuse(read.error);
    const size = picture ?? (await this.windowNow());
    const [left, top, right, bottom] = reach(read.flat());
    if (size && !(left >= 0 && top >= 0 && right <= size.width && bottom <= size.height)) {
      return refuse(`The path reaches from ${left},${top} to ${right},${bottom}, but the ${this.pictureShown() ? "picture" : "window"} whose pixels it counts is ${size.width}x${size.height}.`);
    }
    const drawn = [read[0]![0]!, { x: left, y: top }, { x: right, y: bottom }];
    const where = await this.whereNow(drawn, signal);
    if (where.refused) return where.refused;
    const strokes = read.map((stroke) => stroke.map(where.to));
    const box = reach(strokes.flat());
    const target = this.activeTargetId!;
    const inFrame = !!this.frames?.selected(target);
    if (ref !== undefined) {
      const found = await this.callPageTools<PageActionResult>(`rectOfRefNoScroll(${Number(ref)})`);
      if (!found.success) return this.pageActionFailureOutcome(found, "Bad surface to draw on.", signal);
      const r = found.info as { x: number; y: number; w: number; h: number };
      const from = inFrame ? await this.frames!.point(target, r.x, r.y, false) : { x: r.x, y: r.y };
      const to = inFrame ? await this.frames!.point(target, r.x + r.w, r.y + r.h, false) : { x: r.x + r.w, y: r.y + r.h };
      if (box[0] < from.x - 2 || box[1] < from.y - 2 || box[2] > to.x + 2 || box[3] > to.y + 2) {
        const zero = where.to({ x: 0, y: 0 }), one = where.to({ x: 1, y: 1 });
        const counted = ({ x, y }: Spot) => `${Math.round((x - zero.x) / (one.x - zero.x))},${Math.round((y - zero.y) / (one.y - zero.y))}`;
        return refuse(`The path counts the same pixels as x/y, where @${ref} reaches from ${counted(from)} to ${counted(to)}, and it leaves that.`);
      }
    }
    const risky = await this.riskyPress(strokes.map((stroke) => [stroke[0]!, stroke.at(-1)!]));
    if (risky) return pressesUnasked(risky);
    const page = this.navigatedAt.get(target);
    // The longer the drawing, the fewer stops on its straight lines.
    const apart = Math.max(12, strokes.reduce((sum, stroke) => sum + stroke.reduce((n, at, i) => n + (i ? Math.hypot(at.x - stroke[i - 1]!.x, at.y - stroke[i - 1]!.y) : 0), 0), 0) / 400);
    let done = 0;
    let lost: BrowserActionOutcome | undefined;
    for (const own of read) {
      if (this.activeTargetId !== target || this.navigatedAt.get(target) !== page) break;
      // A stroke can move the page itself: a message comes up, a hint goes.
      const here = done ? await this.whereNow(drawn, signal) : where;
      if ((lost = here.refused)) break;
      const stroke = own.map(here.to), from = stroke[0]!, to = stroke.at(-1)!;
      try {
        await this.realDrag(from.x, from.y, to.x, to.y, signal, true, true, stopsOf(stroke, apart));
      } catch (error) {
        if (signal?.aborted || this.navigatedAt.get(target) === page) throw error;
        break;
      }
      done++;
    }
    if (lost) return { ...lost, error: `Stroke ${done + 1} of ${strokes.length} was not drawn. ${lost.error}` };
    await this.waitForSettle(signal, { maxMs: 2500 });
    const { observation, warnings } = await this.observe(signal);
    if (done < strokes.length) {
      return { ok: false, reason: "page_changed", error: `Another page came up after stroke ${done} of ${strokes.length}, so the rest was not drawn.`, observation, warnings };
    }
    return { ok: true, strokes: done, detail: { strokes: done }, observation, warnings };
  }

  /**
   * Runs JavaScript in the page and returns its JSON-serialized value — the
   * escape hatch for data extraction and anything without a dedicated action.
   * An expression, statements, a function body or a whole function all work.
   */
  async evalJs(js: string): Promise<{
    ok: boolean;
    value?: string;
    error?: string;
  }> {
    const cap = clampNumber(
      Number(process.env.TAU_BROWSER_EVAL_MAX_CHARS),
      500,
      50_000,
      5_000,
    );
    // The console's way comes first for code that names things or waits outside
    // of any function: there a name may be used again, and later code sees the
    // newest. A block can also use a name the page has, a function may `return`.
    const block = `{${js}\n}`;
    const forms: Array<[code: string, asInConsole: boolean]> = [
      [js, true],
      [block, true],
      [`(async () => ${block})()`, false],
    ];
    if (!namesAtTheTop(js)) forms.unshift([js, false]);
    if (FUNCTION_ONLY.test(js)) forms.unshift([`(${js}\n)()`, false]);
    let unread: string | undefined;
    try {
      for (const [code, asInConsole] of forms) {
        const { value, error, neverRan } = await this.runWritten(code, asInConsole);
        // Code that ran is never run again, whatever became of it.
        if (neverRan) {
          unread ??= error;
          continue;
        }
        if (error !== undefined) return { ok: false, error };
        const text = value === undefined ? "undefined" : safeJson(value, cap);
        if (ASKS_WHERE.test(js) && TELLS_WHERE.test(text)) await this.positionsWereRead();
        return { ok: true, value: text };
      }
      return { ok: false, error: unread };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** One try at code the model wrote. `neverRan`: the browser could not even read it. */
  private async runWritten(code: string, asInConsole: boolean): Promise<{ value?: unknown; error?: string; neverRan?: boolean }> {
    const client = this.requireClient();
    const { sessionId, contextId } = await this.activeRuntime();
    const run = (expression: string, more: Record<string, unknown>) =>
      client.send<EvaluateResult>(
        "Runtime.evaluate",
        {
          expression,
          returnByValue: true,
          awaitPromise: true,
          userGesture: true,
          ...more,
          ...(contextId !== undefined ? { contextId } : {}),
        },
        sessionId,
        20_000,
      );
    let ran = await run(code, asInConsole ? { replMode: true, objectGroup: "console" } : {});
    const last = ran.result?.value;
    // The console does not wait for a promise on the last line, and it looks like
    // an empty object. `$_` is that last value once more; here it is waited for.
    if (asInConsole && !ran.exceptionDetails && last && typeof last === "object" && Object.keys(last).length === 0 && !Array.isArray(last)) {
      ran = await run("$_", { includeCommandLineAPI: true });
    }
    const failed = ran.exceptionDetails;
    if (failed) {
      return {
        error: (failed.exception?.description ?? failed.text ?? "Page script failed").split("\n")[0],
        // Such an error has a place in the code, but no trail of calls.
        neverRan: failed.exception?.className === "SyntaxError" && failed.scriptId !== undefined && !failed.stackTrace,
      };
    }
    const { value, unserializableValue } = ran.result ?? {};
    return { value: value === undefined ? unserializableValue : value };
  }

  /** Console messages + uncaught exceptions captured for the active tab. */
  consoleLogs(options: {
    level?: string;
    filter?: string;
    limit?: number;
    clear?: boolean;
  }): { text: string; captured: number } {
    const targetId = this.activeTargetId;
    const entries = (targetId && this.consoleBuf.get(targetId)) || [];
    const text = formatConsoleEntries(entries, options);
    const captured = entries.length;
    if (options.clear && targetId) this.consoleBuf.set(targetId, []);
    return {
      text:
        text ||
        "(no console messages captured on this tab since it was attached)",
      captured,
    };
  }

  /**
   * Network requests captured for the active tab. With bodies, the newest few
   * listed requests also carry their payload and response body, read back
   * from Chrome's buffer with credentials masked.
   */
  async networkLog(options: {
    filter?: string;
    failedOnly?: boolean;
    limit?: number;
    clear?: boolean;
    bodies?: boolean;
  }): Promise<{ text: string; captured: number; bodies?: string }> {
    const targetId = this.activeTargetId;
    const entries = (targetId && this.networkBuf.get(targetId)) || [];
    const text = formatNetworkEntries(entries, options);
    const captured = entries.length;
    // Read before any clear: clearing drops the listing, not Chrome's buffer,
    // but the request ids to read with live only in the listing.
    const shown = options.bodies ? selectNetworkEntries(entries, options).shown : [];
    const bodies =
      targetId && shown.length > 0
        ? await this.describeBodies(targetId, shown)
        : undefined;
    if (options.clear && targetId) {
      this.networkBuf.set(targetId, []);
      this.networkIndex.set(targetId, new Map());
    }
    return {
      text:
        text ||
        (options.failedOnly
          ? "(no failed requests captured on this tab)"
          : "(no requests captured on this tab since it was attached)"),
      captured,
      ...(bodies ? { bodies } : {}),
    };
  }

  private async describeBodies(
    targetId: string,
    shown: NetworkEntry[],
  ): Promise<string> {
    const wanted = shown
      .filter((entry) => !BODILESS_TYPES.has((entry.type ?? "").toLowerCase()))
      .slice(-BODY_REQUESTS);
    if (wanted.length === 0) {
      return "(none of the listed requests can carry a readable body; filter for an API or document request)";
    }
    const client = this.requireClient();
    const sessionId = this.sessions.get(targetId);
    const blocks: string[] = [];
    for (const entry of wanted) {
      const lines = [`${entry.method} ${networkStatus(entry)} ${entry.url.slice(0, 200)}`];
      const payload = await this.requestPayload(client, entry, sessionId);
      if (payload) lines.push(`  request: ${payload}`);
      lines.push(`  response: ${await this.responseBody(client, entry, sessionId)}`);
      blocks.push(lines.join("\n"));
    }
    return blocks.join("\n");
  }

  private async requestPayload(
    client: CdpClient,
    entry: NetworkEntry,
    sessionId?: string,
  ): Promise<string | undefined> {
    let data = entry.postData;
    if (!data && entry.hasPostData && sessionId) {
      data = await client
        .send<{ postData?: string }>(
          "Network.getRequestPostData",
          { requestId: entry.requestId },
          sessionId,
          10_000,
        )
        .then((got) => got.postData)
        .catch(() => undefined);
    }
    if (data) return clipBody(data, REQUEST_BODY_CHARS);
    return entry.hasPostData ? "(sent, but the browser no longer holds it)" : undefined;
  }

  private async responseBody(
    client: CdpClient,
    entry: NetworkEntry,
    sessionId?: string,
  ): Promise<string> {
    if (entry.error) return "(none: the request failed)";
    if (!entry.finished) return "(none yet: still loading)";
    if (
      entry.status !== undefined &&
      (entry.status === 204 || (entry.status >= 300 && entry.status < 400))
    ) {
      return `(none: HTTP ${entry.status})`;
    }
    if (!sessionId) return "(unavailable: the tab is no longer attached)";
    try {
      const got = await client.send<{ body?: string; base64Encoded?: boolean }>(
        "Network.getResponseBody",
        { requestId: entry.requestId },
        sessionId,
        10_000,
      );
      let body = got.body ?? "";
      if (got.base64Encoded) {
        const bytes = Buffer.from(body, "base64");
        if (!isTextualMime(entry.mime)) {
          return `(${entry.mime || "binary"}, ${bytes.length} bytes, not shown)`;
        }
        body = bytes.toString("utf8");
      }
      if (!body.trim()) return "(empty)";
      return `${entry.mime ? `[${entry.mime}] ` : ""}${clipBody(body, RESPONSE_BODY_CHARS)}`;
    } catch {
      return "(unavailable: the browser no longer holds it, or it arrived before capture started on this tab)";
    }
  }

  /**
   * Hands the visible page to the user for one click and returns the element
   * they chose. The observation that follows lists it first, with a ref.
   */
  async pick(
    hint: string | undefined,
    signal?: AbortSignal,
  ): Promise<BrowserActionOutcome & { picked?: PickedElement }> {
    if (this.headless) {
      return {
        ok: false,
        reason: "pick_unavailable",
        error:
          "The browser is running headless, so there is no window anyone could point in. Ask in words, or close the browser and open it again visible, then pick.",
        warnings: [],
      };
    }
    const client = this.requireClient();
    const sessionId = await this.getActiveSession();
    // The user has to find the window and the tab to point in.
    const browserWindow = await client
      .send<{ windowId?: number; bounds?: { windowState?: string } }>(
        "Browser.getWindowForTarget",
        { targetId: this.activeTargetId },
      )
      .catch(() => null);
    if (
      browserWindow?.windowId !== undefined &&
      browserWindow.bounds?.windowState === "minimized"
    ) {
      await client
        .send("Browser.setWindowBounds", {
          windowId: browserWindow.windowId,
          bounds: { windowState: "normal" },
        })
        .catch(() => undefined);
    }
    await client.send("Page.bringToFront", {}, sessionId).catch(() => undefined);
    await this.pointer.hide();
    const cancel = () => {
      void this.evaluate(CANCEL_PICK_SCRIPT).catch(() => undefined);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    let result: PickOutcome | null;
    try {
      result = await this.evaluate<PickOutcome>(buildPickScript(hint ?? "", PICK_TIMEOUT_MS), {
        awaitPromise: true,
        timeoutMs: PICK_TIMEOUT_MS + 10_000,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        !/context was destroyed|navigated or closed|Cannot find context|Target closed|Promise was collected/i.test(
          message,
        )
      ) {
        throw error;
      }
      // A navigation tears down the page the picker was waiting in.
      const { observation, warnings } = await this.observe(signal);
      return {
        ok: false,
        reason: "page_changed",
        error:
          "The page navigated while the picker was open, so nothing was picked. Pick again on the page that is open now.",
        observation,
        warnings,
      };
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
    if (!result || "cancelled" in result) {
      return {
        ok: false,
        reason: "pick_cancelled",
        error: signal?.aborted
          ? "The pick was interrupted."
          : "The user closed the picker without choosing anything. Ask them in words instead.",
        warnings: [],
      };
    }
    if ("timedOut" in result) {
      return {
        ok: false,
        reason: "pick_timeout",
        error: `Nobody pointed at anything within ${Math.round(PICK_TIMEOUT_MS / 1000)} seconds. Ask in words instead, or pick again once the user is at the browser.`,
        warnings: [],
      };
    }
    const { observation, warnings } = await this.observe(signal);
    return { ok: true, observation, warnings, picked: result.picked };
  }

  /** Prints the current page to a PDF file at the given local path. */
  async pdf(path: string): Promise<{ savedPath: string; bytes: number }> {
    const client = this.requireClient();
    const sessionId = await this.getActiveSession();
    const target = resolvePath(/\.pdf$/i.test(path) ? path : `${path}.pdf`);
    const { data } = await client.send<{ data: string }>(
      "Page.printToPDF",
      { printBackground: true, preferCSSPageSize: true },
      sessionId,
      60_000,
    );
    const buffer = Buffer.from(data, "base64");
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, buffer);
    return { savedPath: target, bytes: buffer.length };
  }

  /**
   * Emulates a viewport size (responsive/device testing). width=0 height=0
   * clears the override back to the real window size.
   */
  private async giveSize(targetId: string, sessionId: string): Promise<void> {
    const client = this.requireClient();
    const size = this.sizes.get(targetId);
    if (size) await client.send("Emulation.setDeviceMetricsOverride", size, sessionId);
    else await client.send("Emulation.clearDeviceMetricsOverride", {}, sessionId);
    const touch = size ? { enabled: size.mobile, maxTouchPoints: size.mobile ? 5 : 1 } : { enabled: false };
    await client.send("Emulation.setTouchEmulationEnabled", touch, sessionId).catch(() => undefined);
  }

  async resize(
    width: number,
    height: number,
    options: { mobile?: boolean; scale?: number },
    signal?: AbortSignal,
  ): Promise<BrowserActionOutcome> {
    const sessionId = await this.getActiveSession();
    this.picture = undefined;
    if (width === 0 && height === 0) {
      this.sizes.delete(this.activeTargetId!);
    } else {
      const mobile = !!options.mobile;
      this.sizes.set(this.activeTargetId!, {
        width: Math.round(clampNumber(width, 240, 4000, 1280)),
        height: Math.round(clampNumber(height, 240, 4000, 900)),
        deviceScaleFactor: clampNumber(Number(options.scale), 1, 3, mobile ? 2 : 1),
        mobile,
      });
    }
    await this.giveSize(this.activeTargetId!, sessionId);
    await this.waitForSettle(signal, { maxMs: 1500 });
    const { observation, warnings } = await this.observe(signal);
    return {
      ok: true,
      detail:
        width === 0 && height === 0
          ? { reset: true }
          : { width, height, mobile: !!options.mobile },
      observation,
      warnings,
    };
  }

  async goForward(signal?: AbortSignal): Promise<void> {
    const client = this.requireClient();
    const sessionId = await this.getActiveSession();
    const history = await client.send<{
      currentIndex: number;
      entries: Array<{ id: number; url: string }>;
    }>("Page.getNavigationHistory", {}, sessionId);
    if (history.currentIndex >= history.entries.length - 1) {
      throw new Error("No later page in this tab’s history.");
    }
    const entry = history.entries[history.currentIndex + 1]!;
    this.actionAt ||= Date.now();
    await this.freePage(sessionId);
    const moved = this.movedOn(sessionId, 10_000);
    await client.send(
      "Page.navigateToHistoryEntry",
      { entryId: entry.id },
      sessionId,
    );
    await moved;
    await this.waitForSettle(signal);
  }

  /** Reloads the current page; hard=true bypasses the cache (dev loop). */
  async reload(hard: boolean, signal?: AbortSignal): Promise<void> {
    const client = this.requireClient();
    const sessionId = await this.getActiveSession();
    this.actionAt ||= Date.now();
    await this.freePage(sessionId);
    const moved = this.movedOn(sessionId, 15_000);
    await client.send("Page.reload", { ignoreCache: hard }, sessionId);
    await moved;
    await this.waitForContent(signal);
    await this.waitForSettle(signal);
  }

  /**
   * Captures the viewport as a downscaled JPEG. Screenshots are the single
   * heaviest item a browsing session puts in context, so we shrink each one:
   * a sub-1 clip scale plus modest quality cuts the image roughly in half with
   * no loss of the layout information the model actually needs. Both are
   * env-tunable (TAU_BROWSER_SCREENSHOT_SCALE, TAU_BROWSER_SCREENSHOT_QUALITY).
   */
  async screenshot(options?: {
    full?: boolean;
    ref?: number;
    path?: string;
    annotate?: boolean;
  }): Promise<{
    base64?: string;
    mediaType: "image/jpeg" | "image/png";
    savedPath?: string;
    note?: string;
    /** Measured bytes, content hash and real pixel size of what was captured. */
    meta?: ImageMeta;
  }> {
    const client = this.requireClient();
    const sessionId = await this.getActiveSession();
    const scale = clampNumber(
      Number(process.env.TAU_BROWSER_SCREENSHOT_SCALE),
      0.4,
      1,
      0.66,
    );
    const quality = Math.round(
      clampNumber(
        Number(process.env.TAU_BROWSER_SCREENSHOT_QUALITY),
        20,
        90,
        45,
      ),
    );
    const toFile = options?.path
      ? resolvePath(
          /\.(png|jpe?g)$/i.test(options.path)
            ? options.path
            : `${options.path}.png`,
        )
      : undefined;
    const asPng = !!toFile && /\.png$/i.test(toFile);
    const params: Record<string, unknown> = asPng
      ? { format: "png" }
      : { format: "jpeg", quality: toFile ? 80 : quality };
    let note: string | undefined;
    let annotated = false;

    if (options?.annotate) {
      const result = await this.callPageTools<PageActionResult>(
        "annotate()",
      ).catch(() => null);
      if (result?.success) {
        annotated = true;
        note = `Annotated ${(result.info as { labeled?: number })?.labeled ?? ""} elements with their @ref badges.`;
      } else {
        note =
          result?.error ??
          "Could not annotate (observe first); captured plain.";
      }
    }
    let shown: { width: number; height: number } | undefined;
    let of: { what: string; x: number; y: number } | undefined;
    let look: number | undefined;
    // One in a file may never be looked at, so it does not replace one that was shown.
    const counts = !(toFile && this.picture?.targetId === this.activeTargetId);
    try {
      // The clip is in page coordinates, so it moves with the scroll position,
      // and the screen's own scale would multiply the picture's size.
      const view = async () => {
        const [metrics, { result }] = await Promise.all([
          client.send<{
            contentSize?: { width: number; height: number };
            cssContentSize?: { width: number; height: number };
            cssLayoutViewport?: { pageX: number; pageY: number; clientWidth: number; clientHeight: number };
          }>("Page.getLayoutMetrics", {}, sessionId),
          client.send<{ result?: { value?: number } }>("Runtime.evaluate", { expression: "devicePixelRatio", returnByValue: true }, sessionId),
          counts ? this.look(!!options?.full).then((key) => (look = key)) : undefined,
        ]);
        return { at: metrics.cssLayoutViewport ?? { pageX: 0, pageY: 0, clientWidth: 0, clientHeight: 0 }, content: metrics.cssContentSize ?? metrics.contentSize, density: Number(result?.value) || 1 };
      };
      if (options?.ref !== undefined) {
        const rect = await this.callPageTools<PageActionResult>(
          `rectOfRef(${Number(options.ref)})`,
        );
        if (!rect.success) {
          throw new Error(
            rect.error ?? `Cannot resolve @${options.ref} for the screenshot.`,
          );
        }
        const r = rect.info as { x: number; y: number; w: number; h: number };
        if (this.frames?.selected(this.activeTargetId!)) {
          const a = await this.frames.point(this.activeTargetId!, r.x, r.y, false);
          const b = await this.frames.point(this.activeTargetId!, r.x + r.w, r.y + r.h, false);
          r.x = a.x;
          r.y = a.y;
          r.w = b.x - a.x;
          r.h = b.y - a.y;
        }
        const { at, density } = await view();
        const width = Math.max(r.w, 8), height = Math.max(r.h, 8);
        params.clip = {
          x: r.x + at.pageX,
          y: r.y + at.pageY,
          width,
          height,
          scale: (toFile ? 1 : pictureScale(width, height, 1)) / density,
        };
        shown = { width, height };
        of = { what: "an element", x: r.x, y: r.y };
      } else if (options?.full) {
        // Such a picture has no scrollbar, which gives the page more room than it
        // has in the window. Its size and what stands where are taken like that too.
        await this.callPageTools("scrollbar(false)", { top: true }).catch(() => undefined);
        const metrics = await view().catch(() => undefined);
        const content = metrics?.content;
        if (content && content.width > 0 && content.height > 0) {
          const height = Math.min(content.height, 8000);
          const size = toFile ? scale : Math.min(scale, FULL_PICTURE_SIDE / Math.max(content.width, height));
          if (size < scale * 0.75) {
            note = [note, `This page is long, so its picture is small (${Math.round(size * 100)}%): good for the layout, not for reading. Use read for the text, or scroll and take a normal screenshot.`].filter(Boolean).join(" ");
          }
          if (content.height > height) {
            note = [
              note,
              `Page is ${Math.round(content.height)}px tall; captured the first ${height}px.`,
            ]
              .filter(Boolean)
              .join(" ");
          }
          params.captureBeyondViewport = true;
          params.clip = { x: 0, y: 0, width: content.width, height, scale: size / metrics.density };
          shown = { width: content.width, height };
          of = { what: "a page", x: -metrics.at.pageX, y: -metrics.at.pageY };
        }
      } else {
        const metrics = await view().catch(() => undefined);
        const vp = metrics?.at;
        if (metrics && vp && vp.clientWidth > 0 && vp.clientHeight > 0) {
          shown = { width: vp.clientWidth, height: vp.clientHeight };
          params.clip = {
            x: vp.pageX,
            y: vp.pageY,
            width: vp.clientWidth,
            height: vp.clientHeight,
            scale: pictureScale(vp.clientWidth, vp.clientHeight, scale) / metrics.density,
          };
        }
      }
      const { data } = await this.takePicture(params, sessionId, 30_000);
      const mediaType = asPng ? "image/png" : "image/jpeg";
      // Measure what was actually produced: the requested clip, the capture
      // scale and the device pixel ratio all disagree, and only the encoded
      // header knows the answer.
      const buffer = Buffer.from(data, "base64");
      const meta = describeImage(buffer);
      if (meta.width && meta.height && this.activeTargetId && counts) {
        this.picture = shown && { targetId: this.activeTargetId, perX: shown.width / meta.width, perY: shown.height / meta.height, width: meta.width, height: meta.height, of, look };
      }
      if (toFile) {
        mkdirSync(dirname(toFile), { recursive: true });
        writeFileSync(toFile, buffer);
        return { mediaType, savedPath: toFile, note, meta };
      }
      return { base64: data, mediaType, note, meta };
    } finally {
      if (options?.full && options.ref === undefined) await this.callPageTools("scrollbar(true)", { top: true }).catch(() => undefined);
      if (annotated) {
        await this.callPageTools("clearAnnotations()").catch(() => undefined);
      }
    }
  }

  async closeBrowser(): Promise<void> {
    const { client, child } = this;
    if (client?.isOpen) {
      if (this.mode === "spawned") {
        await client.send("Browser.close", {}, undefined, 5_000).catch(() => {
          child?.kill();
        });
      }
      client.close();
    }
    if (child && child.exitCode === null) {
      // It may still be saving; one that hangs would keep its profile.
      setTimeout(() => {
        if (child.exitCode === null) child.kill();
      }, 10_000).unref();
    }
    this.resetState();
  }

  /**
   * Requests of this tab that have no answer yet and began at `since` or later.
   * The browser does not call an answer finished when the page never reads it to
   * the end, so data that has come and sends nothing more counts as answered.
   */
  private pendingRequests(types: ReadonlySet<string>, since: number): NetworkEntry[] {
    const targetId = this.activeTargetId ?? "";
    const index = this.networkIndex.get(targetId);
    const waiting: NetworkEntry[] = [];
    for (const requestId of this.inflight.get(targetId) ?? []) {
      const entry = index?.get(requestId);
      if (!entry?.type || !types.has(entry.type) || entry.ts < since) continue;
      if (DATA_TYPES.has(entry.type) && (entry.blind || (entry.answeredAt && Date.now() - entry.answeredAt > 400))) continue;
      waiting.push(entry);
    }
    return waiting;
  }

  /**
   * What the running action asked the server for. On a page that keeps asking for
   * things on its own (adverts, counters, live data) only what soon follows the
   * last key or press counts.
   */
  private askedByAction(since: number, withinMs: number): NetworkEntry[] {
    const all = this.networkBuf.get(this.activeTargetId ?? "") ?? [];
    let busy = false;
    for (let i = all.length - 1; i >= 0 && !busy && all[i]!.ts > since - 1_500; i--) {
      busy = !!all[i]!.own && all[i]!.ts < since && ANSWER_TYPES.has(all[i]!.type ?? "");
    }
    const acted = Math.max(since, this.client?.lastInputAt ?? 0);
    return this.pendingRequests(ANSWER_TYPES, since).filter(
      (entry) => entry.main || (!entry.own && (!busy || entry.ts - acted < withinMs)),
    );
  }

  /**
   * Whether a request comes from the page itself: nothing is being done to it, it
   * was just opened, or it keeps asking for the same address anyway. An address
   * that takes POST may serve everything the page does, so it tells nothing.
   */
  private askedByPage(targetId: string, url: string, method = "GET"): boolean {
    const opened = this.navigatedAt.get(targetId) ?? 0;
    if (!this.actionAt || !this.acting || this.actionAt < opened) return true;
    if (method !== "GET") return false;
    const all = this.networkBuf.get(targetId) ?? [];
    const place = url.split(/[?#]/, 1)[0];
    let times = 0;
    for (let i = all.length - 1; i >= 0 && all[i]!.ts > Math.max(opened + 3_000, Date.now() - 10_000); i--) {
      if (all[i]!.own && all[i]!.url.split(/[?#]/, 1)[0] === place && ++times >= 3) return true;
    }
    return false;
  }

  /**
   * A page that was just opened is ready when its window is filled and no more
   * controls come, not when its last advert has loaded. While there is only a
   * header or a loading screen to see, it is ready once nothing comes in for it.
   */
  private async waitForContent(signal?: AbortSignal, maxMs = 20_000, again = false): Promise<void> {
    const start = Date.now();
    let filledAt = 0;
    let size = -1;
    let builtAt = start;
    let controls = -1;
    let controlsAt = start;
    let someAt = 0;
    let parsing = false;
    let bare = false;
    let veiled = false;
    let veiledAt = 0;
    while (!signal?.aborted && !this.frameClosed() && Date.now() - start < maxMs) {
      // One patient question: a busy page answers it as soon as it can.
      const seen = await this.evaluate<PageFill>(PAGE_CONTENT_SCRIPT, { timeoutMs: Math.max(3_000, start + maxMs - Date.now()) }).catch(unlessSilent);
      const targetId = this.activeTargetId ?? "";
      this.shownAt = this.navigatedAt.get(targetId) ?? 0;
      const now = Date.now();
      if (seen?.size !== size) {
        size = seen?.size ?? -1;
        builtAt = now;
      }
      someAt = seen?.content ? someAt || now : 0;
      parsing = seen?.parsing ?? true;
      if (seen?.controls !== controls) {
        controls = seen?.controls ?? -1;
        controlsAt = now;
      }
      // Files that stopped coming are not waited for, nor is data that the server
      // holds back. The first file takes longer on a slow connection.
      const came = (this.networkBuf.get(targetId) ?? []).some((e) => e.finished && !e.main && e.ts > start - 1_000 && FILE_TYPES.has(e.type ?? ""));
      const files = this.pendingRequests(FILE_TYPES, start - 20_000).length > 0 && now - (this.fileAt.get(targetId) ?? 0) < (came ? 2_000 : 5_000);
      const filled = seen?.content === 2 && !seen.thin && !seen.drawn && !parsing && (!seen.busy || now - builtAt >= 700) && !(seen.bare && files);
      filledAt = filled ? filledAt || now : 0;
      bare = seen?.bare ?? true;
      if (seen) {
        const patience = seen.busy || !someAt ? 10_000 : again ? 6_000 : 2_500;
        const data = this.pendingRequests(DATA_TYPES, now - patience).length > 0;
        // Lists come with data. What asks without end brings no controls, and is not waited for.
        const settled = filled && ((!data && now - controlsAt >= 500) || now - controlsAt >= (!again && controls <= FEW_CONTROLS && this.lacksData ? 4_000 : 1_500) || now - filledAt > 6_000);
        const still = now - builtAt >= (!someAt ? 2_000 : parsing ? 1_000 : 250);
        if (settled || (!files && !data && still && (someAt || seen.done || now - start > 8_000))) {
          if (now - veiledAt > 600) {
            veiled = filled && controls <= FEW_CONTROLS && (await this.isVeiled());
            veiledAt = Date.now();
          }
          if (!veiled) break;
        }
        if (someAt && now - someAt > 10_000) break;
      }
      await sleep(45, signal).catch(() => undefined);
    }
    // The next look waits for the rest; one that brought nothing new takes the page as it is, unless there is nothing to see yet.
    const more = !this.frameClosed() && (veiled || (controls <= FEW_CONTROLS && this.lacksData) || ((!filledAt || bare) && (parsing || this.pendingRequests(BUILDING_TYPES, start - 20_000).length > 0)));
    this.unfinished = more && !(again && someAt && size === this.unfinished) ? size : 0;
  }

  /** Nothing of the data that the page asked for has come yet: most often that is what it is there to show. */
  private get lacksData(): boolean {
    const targetId = this.activeTargetId ?? "", opened = this.navigatedAt.get(targetId) ?? 0;
    return this.pendingRequests(DATA_TYPES, Math.max(opened, Date.now() - 20_000)).length > 0 &&
      !(this.networkBuf.get(targetId) ?? []).some((e) => e.finished && !e.blind && e.ts >= opened && DATA_TYPES.has(e.type ?? ""));
  }

  /**
   * While a page is still getting its parts, a loading screen may lie over the
   * little that is there already. Only pictures tell: where the page has its
   * words, nothing is drawn.
   */
  private async isVeiled(): Promise<boolean> {
    const targetId = this.activeTargetId ?? "";
    // What has come needs a moment to take effect.
    const coming = (this.networkBuf.get(targetId) ?? []).some((e) =>
      e.loader !== "" && BUILDING_TYPES.has(e.type ?? "") && (!e.finished || Date.now() - (e.answeredAt ?? 0) < 3_000));
    if (!coming || Date.now() < this.noPictureBefore || this.frames?.selected(targetId)) return false;
    const words = await this.evaluate<object[]>(SHOWN_WORDS_SCRIPT).catch(() => null);
    for (const clip of words ?? []) {
      const shot = await this.takePicture({ format: "png", clip }, await this.getActiveSession(), 1_500).catch(() => undefined);
      if (!shot) this.noPictureBefore = Date.now() + 60_000;
      // One plain colour packs into next to nothing, four letters do not.
      if (!shot || shot.data.length > 260) return false;
    }
    return !!words?.length;
  }

  /**
   * Before the page is looked at again: a tab that it opened since then is
   * followed, as the browser itself does, and a page that was still arriving
   * gets time for the rest.
   */
  async catchUp(signal?: AbortSignal): Promise<void> {
    const sessionId = this.sessions.get(this.activeTargetId ?? "");
    if (sessionId && this.client?.silence(sessionId) === "arriving") await this.waitForContent(signal);
    const opened = this.openedTab;
    this.openedTab = undefined;
    if (opened && opened !== this.activeTargetId && (await this.listTabs()).some((tab) => tab.targetId === opened)) {
      this.activeTargetId = opened;
      await this.getActiveSession();
      await this.waitForSettle(signal, { maxMs: 4000 });
      this.sessionNotes.push("The page opened a new tab after your last action; switched to it.");
    }
    if (this.halfShown) await this.waitForContent(signal, 12_000, true);
  }

  /** The page in this tab was shown before all of it was there. */
  private get halfShown(): boolean {
    return this.unfinished !== 0 && this.shownAt === (this.navigatedAt.get(this.activeTargetId ?? "") ?? 0);
  }

  /**
   * Waits for the page's answer to the running action and no longer: until the
   * page is still, the requests this action started are back and, when it opened
   * another page, that page shows something. A feed that ticks on its own and
   * requests that were already open do not count.
   */
  private async waitForSettle(
    signal?: AbortSignal,
    options?: { maxMs?: number; quietMs?: number; answeredMs?: number },
  ): Promise<void> {
    const maxMs = options?.maxMs ?? 4000;
    const start = Date.now();
    const since = this.actionAt || start;
    const targetId = this.activeTargetId ?? "";
    let quietMs = options?.quietMs ?? QUIET_MS;
    while (!signal?.aborted && !this.frameClosed()) {
      const left = Math.max(quietMs, Math.min(900, maxMs - (Date.now() - start)));
      const still = await this.evaluate<boolean | "undrawn">(buildQuietScript(quietMs, left, options?.answeredMs), { awaitPromise: true, timeoutMs: left + 2_000 }).catch(unlessSilent);
      if (still === "undrawn" && (await this.keepDrawn(targetId))) continue;
      const moved = this.navigatedAt.get(targetId) ?? 0;
      if (this.pendingRequests(ANSWER_TYPES, since).some((e) => e.main) || (moved >= since && moved !== this.shownAt)) {
        await this.waitForContent(signal);
        quietMs = QUIET_MS;
        if (Date.now() - start > 40_000) return;
        continue;
      }
      if (still === null && Date.now() - start < 300) {
        // The page went away between two looks; the next one tells where to.
        await sleep(30, signal).catch(() => undefined);
        continue;
      }
      const patience = Math.min(maxMs, 2500);
      const asked = () => this.askedByAction(since, 300 + quietMs).length > 0;
      if (!asked() || Date.now() - start >= patience) {
        // The caller should not take a slow server for a dead button.
        this.unanswered = moved < since && asked();
        return;
      }
      while (!signal?.aborted && Date.now() - start < patience && asked()) await sleep(20, signal).catch(() => undefined);
    }
  }

  /**
   * Finds a target and brings it into view. An empty layer over it is the shade
   * of a page at work: it is given a moment to go. Anything else is told at once.
   */
  private async prepared(ask: string, signal?: AbortSignal): Promise<ClickPrepareResult> {
    let until = Date.now() + 3_000;
    let cleared = false, brought = false;
    for (;;) {
      const prep = await this.callPageTools<ClickPrepareResult>(ask, { awaitPromise: true, frameStays: brought });
      // In good view for the frame, but the window shows another part of it, or something of the page around lies there.
      if (prep.success && !(await this.frameShows(prep.x!, prep.y!, brought ? 500 : 0)) && !brought && !signal?.aborted) {
        brought = true;
        await this.callPageTools("scrollTo(window.__tauPageState.target, true)");
        continue;
      }
      if (prep.reason === "element_covered" && !cleared && !signal?.aborted) {
        cleared = true;
        if (await this.clearConsent(signal)) {
          this.sessionNotes.push("A cookie message lay over the target; I accepted it first.");
          until = Date.now() + 3_000;
          continue;
        }
      }
      if (!prep.shade || signal?.aborted || Date.now() > until) return prep;
      await sleep(80, signal).catch(() => undefined);
    }
  }

  /**
   * Whether the window shows that spot of the frame that is being worked in. The
   * frame itself cannot tell: it may reach beyond the window. Given time, the
   * page around it has to stand still as well; it follows a moment later.
   */
  private async frameShows(x: number, y: number, withinMs = 0): Promise<boolean> {
    const { frames, activeTargetId: target } = this;
    if (!target || !frames?.selected(target)) return true;
    let last: Spot | undefined;
    for (const until = Date.now() + withinMs; ; await sleep(20)) {
      const now = await frames.point(target, x, y).catch((error: Error) => (error.message.startsWith("element_covered") ? undefined : { x, y }));
      if (now && (!withinMs || (last && Math.hypot(now.x - last.x, now.y - last.y) < 1))) return true;
      if (Date.now() >= until) return !!now;
      last = now;
    }
  }

  private async findShift(sessionId: string): Promise<void> {
    const seen = await this.requireClient()
      .send<{ result?: { value?: Spot } }>("Runtime.evaluate", { expression: "({ x: visualViewport.offsetLeft, y: visualViewport.offsetTop })", returnByValue: true }, sessionId, 2_000)
      .catch(() => undefined);
    this.shifted = seen?.result?.value ?? { x: 0, y: 0 };
  }

  /** One event of the mouse, at a place that is given in pixels of the page's window. */
  private mouse(sessionId: string, type: string, x: number, y: number, more?: Record<string, unknown>): Promise<unknown> {
    return this.requireClient().send("Input.dispatchMouseEvent", { type, x: x - this.shifted.x, y: y - this.shifted.y, ...more }, sessionId);
  }

  /**
   * Eased mouse move that ends exactly on (x, y): the path varies like a hand's,
   * the end does not, or thin targets are missed. With `whole` the point is on
   * the whole page's picture, not inside the frame that is being worked in.
   */
  private async moveMouse(
    x: number,
    y: number,
    signal?: AbortSignal,
    buttons = 0,
    whole = false,
    direct = false,
  ): Promise<{ tx: number; ty: number }> {
    const sessionId = await this.getActiveSession();
    const check = this.frames && this.activeTargetId ? this.frames.guard(this.activeTargetId) : () => {};
    await this.findShift(sessionId);
    const point = this.frames && this.activeTargetId && !whole
      ? await this.frames.point(this.activeTargetId, x, y)
      : { x, y };
    const tx = point.x;
    const ty = point.y;
    if (this.watched) void this.pointer.glide(sessionId, tx, ty);
    const sx = Math.max(0, Math.round(tx - rnd(40, 90)));
    const sy = Math.max(0, Math.round(ty - rnd(25, 60)));
    const steps = direct ? 1 : 4 + Math.floor(rnd(0, 3));
    for (let i = 1; i <= steps; i++) {
      check();
      const t = i / steps;
      const e = t * t * (3 - 2 * t);
      const sent = Date.now();
      await this.mouse(sessionId, "mouseMoved", i === steps ? tx : Math.round(sx + (tx - sx) * e), i === steps ? ty : Math.round(sy + (ty - sy) * e), { buttons });
      // A page that is hardly drawn takes a second for each step: go straight there.
      if (Date.now() - sent > 300) i = Math.max(i, steps - 1);
      await sleep(direct ? 0 : rnd(6, 16), signal);
    }
    // After a scroll the browser can go on giving the pointer to the page around a frame, for good when that
    // is a frame in a frame. It looks again soon after it has drawn the window, and it does that for a picture.
    if (buttons || whole || !this.frames?.selected(this.activeTargetId ?? "")) return { tx, ty };
    const arrived = () => this.evaluate<boolean>(`!!document.elementFromPoint(${x}, ${y})?.matches(":hover")`).catch(() => true);
    for (let tries = 0; tries < 15 && !(await arrived()); tries++) {
      const dot = { format: "jpeg", quality: 1, clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 } };
      if (tries % 5 === 0) await this.requireClient().send("Page.captureScreenshot", dot, sessionId, 1_000).catch(() => undefined);
      else await sleep(30, signal);
      check();
      await this.mouse(sessionId, "mouseMoved", tx, ty);
    }
    return { tx, ty };
  }

  /**
   * Trusted press through CDP input dispatch at a point the pointer is already
   * on. Sites see the same events a person's mouse produces (isTrusted true),
   * so React/Vue/anti-bot handlers respond.
   */
  private async pressMouse(tx: number, ty: number, signal?: AbortSignal, style: PressStyle = {}): Promise<void> {
    const sessionId = await this.getActiveSession();
    const check = this.frames && this.activeTargetId ? this.frames.guard(this.activeTargetId) : () => {};
    const button = style.button ?? "left";
    const clickCount = style.count ?? 1;
    const held = { ...(style.modifiers ? { modifiers: style.modifiers } : {}) };
    for (let c = 1; c <= clickCount; c++) {
      check();
      if (this.watched) this.pointer.hold(sessionId, tx, ty);
      await this.mouse(sessionId, "mousePressed", tx, ty, { button, clickCount: c, buttons: { left: 1, right: 2, middle: 4 }[button], ...held });
      try {
        await sleep(style.holdMs || rnd(45, 95), signal);
      } finally {
        if (this.watched) this.pointer.release();
        await this.mouse(sessionId, "mouseReleased", tx, ty, { button, clickCount: c, buttons: 0, ...held });
      }
      if (c < clickCount) await sleep(rnd(40, 90), signal);
    }
    this.pressedAt = Date.now();
  }

  /**
   * Real mouse drag: press on the source, eased path to the target (with the
   * button held), settle, release. Sliders, canvases, and reorder handles
   * respond to this. What the browser itself drags and drops is handed over by
   * it and goes on as drag events; otherwise a visible window would take it to
   * the user's own mouse. Returns whether that happened. A `line` is followed as
   * fast as the page takes it. Many pages look at the mouse no more than 60 times
   * a second, so it rests that long wherever the line gets its shape. What lies
   * outside of the window is brought there by `bring` once the thing is picked
   * up, as the edge of a window does for a person; it tells where it is then.
   */
  private async realDrag(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    signal?: AbortSignal,
    fromWhole = false,
    toWhole = false,
    line?: Stop[],
    bring?: () => Promise<Spot>,
  ): Promise<boolean> {
    const client = this.requireClient();
    const sessionId = await this.getActiveSession();
    const check = this.frames && this.activeTargetId ? this.frames.guard(this.activeTargetId) : () => {};
    const from = await this.moveMouse(x1, y1, signal, 0, fromWhole, !!line);
    if (line) await sleep(17, signal);
    const inWindow = async ({ x, y }: Spot, seen: boolean): Promise<Spot> => (this.frames && this.activeTargetId && !toWhole ? this.frames.point(this.activeTargetId, x, y, seen) : { x, y });
    // What still has to be brought only gives the direction until then.
    let to = await inWindow({ x: x2, y: y2 }, !bring), base: Spot = { x: from.tx, y: from.ty };
    check();
    await this.mouse(sessionId, "mousePressed", from.tx, from.ty, { button: "left", clickCount: 1, buttons: 1 });
    let lastX = from.tx, lastY = from.ty, entered = false, arrived = false, dropped = false;
    this.dragData = undefined;
    const takeOver = (enabled: boolean) =>
      client.send("Input.setInterceptDrags", { enabled }, sessionId).then(() => true, () => false);
    // Sliders, captured pointers and drag-and-drop only follow moves that name the held button.
    const held = (await takeOver(true)) ? { button: "left", buttons: 1 } : { buttons: 1 };
    const carry = (type: string) =>
      client.send("Input.dispatchDragEvent", { type, x: lastX - this.shifted.x, y: lastY - this.shifted.y, data: this.dragData }, sessionId);
    const move = async () => {
      if (this.watched) this.pointer.hold(sessionId, lastX, lastY);
      if (!this.dragData) return void (await this.mouse(sessionId, "mouseMoved", lastX, lastY, held));
      if (!entered) await carry("dragEnter");
      entered = true;
      await carry("dragOver");
    };
    try {
      if (!line) await sleep(rnd(80, 150), signal);
      if (bring) {
        const far = Math.hypot(to.x - base.x, to.y - base.y) || 1;
        for (let i = 1; i <= 3; i++) {
          lastX = Math.round(from.tx + ((to.x - base.x) / far) * 6 * i);
          lastY = Math.round(from.ty + ((to.y - base.y) / far) * 6 * i);
          await move();
          await sleep(rnd(12, 28), signal);
        }
        to = await inWindow(await bring(), true);
        const was = this.shifted;
        await this.findShift(sessionId);
        base = { x: lastX - was.x + this.shifted.x, y: lastY - was.y + this.shifted.y };
      }
      const steps = line?.length ?? 8 + Math.floor(rnd(0, 4));
      for (let i = 1; i <= steps; i++) {
        check();
        const t = i / steps;
        const e = t * t * (3 - 2 * t);
        lastX = line ? line[i - 1]!.x : i === steps ? to.x : Math.round(base.x + (to.x - base.x) * e);
        lastY = line ? line[i - 1]!.y : i === steps ? to.y : Math.round(base.y + (to.y - base.y) * e);
        const sent = Date.now();
        await move();
        const rest = !line ? rnd(12, 28) : line[i - 1]!.shapes ? 17 - (Date.now() - sent) : 0;
        await sleep(Math.max(0, rest), signal);
      }
      if (!line) await sleep(rnd(80, 160), signal);
      check();
      if (this.dragData && !entered) await move();
      arrived = true;
    } finally {
      if (this.watched) this.pointer.release();
      try {
        if (this.dragData) {
          await carry(arrived ? "drop" : "dragCancel");
          dropped = arrived;
        } else {
          await this.mouse(sessionId, "mouseReleased", lastX, lastY, { button: "left", clickCount: 1, buttons: 0 });
          // Handed over at the last instant. A page that still drags takes no other input.
          if (this.dragData) await carry("dragCancel");
        }
      } finally {
        // The user's own drags are theirs again, whatever happened.
        await takeOver(false);
      }
    }
    return dropped;
  }

  private async dispatchKey(normalizedKey: string): Promise<void> {
    const entry = KEY_MAP[normalizedKey]!;
    await this.dispatchParsedKey({ entry, modifiers: 0 });
  }

  private async dispatchParsedKey(parsed: ParsedChord, holdMs = 0, signal?: AbortSignal): Promise<void> {
    const { entry, modifiers, commands } = parsed;
    const client = this.requireClient();
    const sessionId = await this.getActiveSession();
    const base = {
      key: entry.key,
      code: entry.code,
      windowsVirtualKeyCode: entry.vk,
      // Elsewhere F5 and Alt+Left need it. A Mac counts its keys otherwise, takes these for others and passes
      // what no page has used on to the browser's menu, which then opens "About Chrome".
      ...(this.onMac ? {} : { nativeVirtualKeyCode: entry.vk }),
      ...(modifiers ? { modifiers } : {}),
    };
    const withText = !!entry.text && !(modifiers & ~8);
    const down = {
      type: withText ? "keyDown" : "rawKeyDown",
      ...base,
      ...(withText ? { text: entry.text } : {}),
      ...(commands?.length ? { commands } : {}),
    };
    await client.send("Input.dispatchKeyEvent", down, sessionId);
    try {
      if (holdMs > 0) {
        // A held key starts repeating after half a second, as keyboards do.
        const until = Date.now() + holdMs;
        await sleep(Math.min(holdMs, 500), signal).catch(() => undefined);
        while (Date.now() < until && !signal?.aborted) {
          await client.send("Input.dispatchKeyEvent", { ...down, autoRepeat: true }, sessionId);
          await sleep(Math.max(1, Math.min(33, until - Date.now())), signal).catch(() => undefined);
        }
      }
    } finally {
      await client.send("Input.dispatchKeyEvent", { type: "keyUp", ...base }, sessionId);
    }
  }

  private async callPageTools<T>(
    invocation: string,
    options?: { awaitPromise?: boolean; timeoutMs?: number; top?: boolean; frameStays?: boolean },
  ): Promise<T> {
    if (this.activeTargetId && !options?.frameStays && /^(?:prepare|fill|scrollTo|scrollLike|rectOfRef(?!NoScroll)|frameInfo)/.test(invocation)) {
      await this.frames?.reveal(this.activeTargetId);
    }
    const pageConfig = JSON.stringify({ sessionKey: this.refRegistryKey });
    return this.evaluate<T>(
      "window.__tauPageConfig = " +
        pageConfig +
        ";\n" +
        PAGE_TOOLS_SCRIPT +
        "\n window.__tauPageTools." +
        invocation,
      options,
    );
  }

  /** Runs in the frame that is being worked in, or with `top` in the page itself. */
  private async evaluate<T>(
    expression: string,
    options?: { awaitPromise?: boolean; timeoutMs?: number; top?: boolean },
  ): Promise<T> {
    const client = this.requireClient();
    const scope: FrameScope = options?.top ? { sessionId: await this.getActiveSession() } : await this.activeRuntime();
    const evaluated = await client.send<EvaluateResult>(
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
        awaitPromise: options?.awaitPromise ?? false,
        userGesture: true,
        ...(scope.contextId !== undefined ? { contextId: scope.contextId } : {}),
      },
      scope.sessionId,
      options?.timeoutMs ?? 30_000,
    );
    if (evaluated.exceptionDetails) {
      const description =
        evaluated.exceptionDetails.exception?.description ??
        evaluated.exceptionDetails.text ??
        "Page script failed";
      throw new Error(description.split("\n")[0]);
    }
    return evaluated.result?.value as T;
  }

  private async activeRuntime(): Promise<FrameScope> {
    const sessionId = await this.getActiveSession();
    return this.frames?.runtime(this.activeTargetId!, sessionId) ?? { sessionId };
  }

  private requireClient(): CdpClient {
    if (!this.client?.isOpen) {
      throw new Error(
        "The browser is not running. Use the open action to start it.",
      );
    }
    return this.client;
  }

  private async ensureActiveTarget(): Promise<void> {
    const client = this.requireClient();
    const pages = await this.listTabs();
    if (pages.some((p) => p.active)) return;
    if (pages.length > 0) {
      // Where the browser went when a tab closed; of several windows, the one used last.
      const probes = await Promise.all(pages.map(({ targetId }) => this.probeTabFocus(this.sessions.get(targetId) ?? "")));
      const used = [...this.usedTabs].reverse();
      const shown = pages.filter((_, i) => probes[i]?.visible).map(({ targetId }) => targetId);
      const targetId = (this.activeTargetId = used.find((id) => shown.includes(id)) ?? shown[0] ?? used[0] ?? pages[0]!.targetId);
      // Of several windows only the one in front is drawn once it was pressed.
      if (shown.length > 1) await client.send("Target.activateTarget", { targetId }).catch(() => undefined);
    } else {
      const { targetId } = await client.send<{ targetId: string }>(
        "Target.createTarget",
        { url: "about:blank" },
      );
      this.activeTargetId = targetId;
    }
    await this.getActiveSession();
  }

  private async getActiveSession(): Promise<string> {
    if (!this.activeTargetId) {
      await this.ensureActiveTarget();
    }
    const targetId = this.activeTargetId!;
    if (this.usedTabs.at(-1) !== targetId) this.usedTabs = [...this.usedTabs.filter((id) => id !== targetId), targetId];
    const sessionId = await this.ensureTargetSession(targetId);
    await this.prepareTargetForAutomation(targetId, sessionId);
    if (this.focusTarget !== targetId) await this.keepInFront(targetId, sessionId);
    if (this.actionAt) this.guardDoor(sessionId);
    return sessionId;
  }

  /**
   * A browser stops drawing and answering in a window that others cover, so
   * clicks there take half a minute or never land. The driven tab is told it is
   * in front; only that one, so the user's own tab can still be recognised.
   */
  private async keepInFront(targetId: string, sessionId: string): Promise<void> {
    const client = this.requireClient();
    const released = (this.releasedTarget = this.focusTarget);
    const previous = released ? this.sessions.get(released) : undefined;
    const tell = (enabled: boolean, to: string) =>
      client.send("Emulation.setFocusEmulationEnabled", { enabled }, to).then(() => undefined, () => undefined);
    this.focusTarget = targetId;
    if (this.casting && previous) void client.send("Page.stopScreencast", {}, previous).catch(() => undefined);
    this.casting = false;
    // A page that is stuck answers late or never, and nothing waits for that.
    const told = (previous ? tell(false, previous) : Promise.resolve()).then(() => {
      if (this.releasedTarget === released) this.releasedTarget = undefined;
    });
    await Promise.race([Promise.all([told, tell(true, sessionId)]), sleep(1_000)]);
  }

  /**
   * In a window that is minimized or lies behind another one, the browser stops
   * drawing a page once it was pressed, and what the page does step by step hangs.
   * A tiny picture that is always wanted, and thrown away, keeps it going; the
   * window stays where the user put it.
   */
  private async keepDrawn(targetId: string): Promise<boolean> {
    const sessionId = this.sessions.get(targetId);
    if (!sessionId || this.casting) return false;
    this.casting = true;
    const tiny = { format: "jpeg", quality: 1, maxWidth: 16, maxHeight: 16, everyNthFrame: 1_000 };
    return this.requireClient().send("Page.startScreencast", tiny, sessionId).then(() => true, () => false);
  }

  /**
   * Attaches to a page once and installs only the lightweight activity tracker.
   * Background tabs stay free of console/network capture until the user or the
   * tool actually makes one active.
   */
  private async ensureTargetSession(targetId: string): Promise<string> {
    const client = this.requireClient();
    const cached = this.sessions.get(targetId);
    if (cached) return cached;
    const pending = this.sessionPromises.get(targetId);
    if (pending) return pending;

    const attachment = (async () => {
      const { sessionId } = await client.send<{ sessionId: string }>(
        "Target.attachToTarget",
        { targetId, flatten: true },
      );
      this.sessions.set(targetId, sessionId);
      this.sessionToTarget.set(sessionId, targetId);
      this.frames?.registerTop(targetId, sessionId);
      await client.send("Page.enable", {}, sessionId).catch(() => undefined);
      await client.send("Runtime.enable", {}, sessionId).catch(() => undefined);
      await this.installTabActivityTracker(targetId, sessionId);
      if (this.sizes.has(targetId)) await this.giveSize(targetId, sessionId).catch(() => undefined);
      return sessionId;
    })();
    this.sessionPromises.set(targetId, attachment);
    try {
      return await attachment;
    } finally {
      if (this.sessionPromises.get(targetId) === attachment) {
        this.sessionPromises.delete(targetId);
      }
    }
  }

  private async prepareTargetForAutomation(
    targetId: string,
    sessionId: string,
  ): Promise<void> {
    if (this.fullyPreparedTargets.has(targetId)) return;
    this.fullyPreparedTargets.add(targetId);
    const client = this.requireClient();
    // Console/network capture and dialog interception ride on these domains;
    // failures are tolerated (an exotic target without them still browses).
    await client.send("Log.enable", {}, sessionId).catch(() => undefined);
    await client
      .send(
        "Network.enable",
        { maxTotalBufferSize: 5_000_000, maxResourceBufferSize: 1_000_000 },
        sessionId,
      )
      .catch(() => undefined);
    await this.installStealth(targetId, sessionId);
  }

  private async installTabActivityTracker(
    targetId: string,
    sessionId: string,
  ): Promise<void> {
    if (this.activityTargets.has(targetId)) return;
    this.activityTargets.add(targetId);
    const client = this.client;
    if (!client) return;
    const source = buildTabActivityScript(this.activityBindingName);
    await client
      .send("Runtime.addBinding", { name: this.activityBindingName }, sessionId)
      .catch(() => undefined);
    await client
      .send("Page.addScriptToEvaluateOnNewDocument", { source }, sessionId)
      .catch(() => undefined);
    // The new-document hook covers future navigations; this covers the page
    // already loaded when Tau attaches to an existing browser.
    await client
      .send(
        "Runtime.evaluate",
        { expression: source, returnByValue: true },
        sessionId,
      )
      .catch(() => undefined);
  }

  /** Discover existing/future pages, attach the tracker once, then align with the focused tab. */
  private async startTabActivityTracking(align = true): Promise<void> {
    const client = this.requireClient();
    await client
      .send("Target.setDiscoverTargets", { discover: true })
      .catch(() => undefined);
    const { targetInfos } = await client.send<{ targetInfos: TargetInfo[] }>(
      "Target.getTargets",
    );
    await Promise.allSettled(
      targetInfos
        .filter(isRegularPage)
        .map((target) => this.ensureTargetSession(target.targetId)),
    );
    if (align) await this.syncFocusedTab(false);
  }

  private async probeTabFocus(
    sessionId: string,
  ): Promise<TabActivityProbe | null> {
    const client = this.client;
    if (!client?.isOpen) return null;
    // A tab that was told it is in front, or is just told that it is not any
    // more, says nothing about the user.
    const tab = this.sessionToTarget.get(sessionId);
    if (tab && (tab === this.focusTarget || tab === this.releasedTarget)) return null;
    const evaluated = await client
      .send<EvaluateResult>(
        "Runtime.evaluate",
        {
          expression:
            `({ focused: document.hasFocus(), ` +
            `visible: document.visibilityState === "visible", ` +
            `url: location.href, title: document.title })`,
          returnByValue: true,
        },
        sessionId,
        2_000,
      )
      .catch(() => null);
    const value = evaluated?.result?.value;
    if (!value || typeof value !== "object") return null;
    const probe = value as Partial<TabActivityProbe>;
    return {
      focused: probe.focused === true,
      visible: probe.visible === true,
      ...(typeof probe.url === "string" ? { url: probe.url } : {}),
      ...(typeof probe.title === "string" ? { title: probe.title } : {}),
    };
  }

  private adoptActiveTarget(
    targetId: string,
    probe: TabActivityProbe,
    announce: boolean,
  ): void {
    if (targetId === this.activeTargetId) return;
    this.activeTargetId = targetId;
    this.lastKnownUrl = probe.url ?? this.lastKnownUrl;
    // At once: a tab that still believes to be in front does not notice when the
    // user comes back to it.
    const sessionId = this.sessions.get(targetId);
    if (sessionId) void this.keepInFront(targetId, sessionId).catch(() => undefined);
    if (announce) {
      const label = probe.title?.trim() || probe.url || "another browser tab";
      this.sessionNotes.push(
        `Browser focus moved to ${label}; Browser followed the active tab.`,
      );
    }
  }

  private async syncFocusedTab(announce: boolean): Promise<void> {
    const entries = [...this.sessions.entries()];
    const probes = await Promise.all(
      entries.map(async ([targetId, sessionId]) => ({
        targetId,
        probe: await this.probeTabFocus(sessionId),
      })),
    );
    const focused = probes.find(
      ({ targetId, probe }) =>
        shouldAdoptTabActivity(this.activeTargetId, targetId, probe),
    );
    if (focused?.probe) {
      this.adoptActiveTarget(focused.targetId, focused.probe, announce);
    }
  }

  private async handleTabActivityBinding(
    params: { name?: string },
    sessionId?: string,
  ): Promise<void> {
    if (params.name !== this.activityBindingName || !sessionId) return;
    const targetId = this.sessionToTarget.get(sessionId);
    if (!targetId || targetId === this.activeTargetId) return;
    const probe = await this.probeTabFocus(sessionId);
    if (!shouldAdoptTabActivity(this.activeTargetId, targetId, probe) || !probe) {
      return;
    }
    this.adoptActiveTarget(targetId, probe, true);
  }

  /**
   * Registers the anti-detection script to run before page JS on every future
   * navigation of this target, overrides the User-Agent (dropping any Headless
   * marker) with a matching Accept-Language, and runs the script once against
   * the current document. Best-effort: a failure here must never block a
   * legitimate action, so every call swallows its error. Runs once per target.
   */
  private async installStealth(
    targetId: string,
    sessionId: string,
  ): Promise<void> {
    if (this.stealthTargets.has(targetId)) return;
    this.stealthTargets.add(targetId);
    const client = this.client;
    if (!client) return;
    if (this.stealthScript) {
      await client
        .send(
          "Page.addScriptToEvaluateOnNewDocument",
          { source: this.stealthScript },
          sessionId,
        )
        .catch(() => undefined);
    }
    if (this.cachedUserAgent) {
      await client
        .send(
          "Emulation.setUserAgentOverride",
          {
            userAgent: this.cachedUserAgent,
            acceptLanguage: "en-US,en;q=0.9",
            // Derived from the browser's own UA: a spoofed platform that
            // contradicts the UA header is a stronger bot signal than none.
            platform: this.stealthPlatform.navigator,
          },
          sessionId,
        )
        .catch(() => undefined);
    }
    // Cover an already-loaded document (e.g. attach-to-existing-tab); the
    // registered script only fires on the next navigation.
    if (this.stealthScript) {
      await client
        .send(
          "Runtime.evaluate",
          { expression: this.stealthScript, returnByValue: true },
          sessionId,
        )
        .catch(() => undefined);
    }
  }

  /**
   * Reads the browser's real User-Agent and Chrome major version once at
   * startup, so the injected stealth script's spoofed userAgentData brands
   * stay consistent with the UA header. Defaults are used if the probe fails.
   */
  private async prepareStealth(): Promise<void> {
    this.stealthTargets.clear();
    let chromeMajor = 131;
    try {
      const client = this.requireClient();
      const version = await client.send<{
        product?: string;
        userAgent?: string;
      }>("Browser.getVersion");
      const rawUa = version.userAgent || "";
      // An attached browser says it is headless only here, before the spoof.
      if (/HeadlessChrome/.test(rawUa)) this.headless = true;
      const cleanUa = rawUa.replace(/HeadlessChrome/g, "Chrome");
      const match = (version.product || rawUa).match(/Chrome\/(\d+)/);
      if (match) chromeMajor = Number(match[1]);
      this.cachedUserAgent = cleanUa || undefined;
    } catch {
      this.cachedUserAgent = undefined;
    }
    this.stealthPlatform = stealthPlatformFromUserAgent(this.cachedUserAgent);
    this.stealthScript = buildStealthScript(chromeMajor, this.stealthPlatform);
  }

  private installClientHooks(): void {
    const client = this.client;
    if (!client) return;
    this.frames = new FrameRouter(client);
    client.on(
      "Target.targetCreated",
      (params: { targetInfo?: TargetInfo }) => {
        const target = params.targetInfo;
        if (!target || !isRegularPage(target)) return;
        if (!this.tabOrder.includes(target.targetId)) this.tabOrder.push(target.targetId);
        if (target.openerId && target.openerId === this.activeTargetId) {
          if (this.outsideTab) {
            this.outsideTab = false;
            // Its own page first: after a close the browser would pick any other tab.
            void client
              .send("Target.activateTarget", { targetId: target.openerId })
              .then(() => client.send("Target.closeTarget", { targetId: target.targetId }))
              .catch(() => undefined);
            return;
          }
          this.openedTab = target.targetId;
        }
        // Event listeners are synchronous in the minimal CDP client; attachment
        // is best-effort and coalesced with any simultaneous explicit switch.
        void this.ensureTargetSession(target.targetId).catch(() => undefined);
      },
    );
    client.on("Target.targetDestroyed", (params: { targetId?: string }) => {
      if (params.targetId && params.targetId === this.activeTargetId) this.tabClosed();
    });
    client.on("Target.detachedFromTarget", (params: { sessionId?: string }) => {
      for (const [targetId, sessionId] of this.sessions) {
        if (sessionId === params.sessionId) {
          client.forgetSilence(sessionId);
          this.sessions.delete(targetId);
          this.sessionToTarget.delete(sessionId);
          this.sessionPromises.delete(targetId);
          this.fullyPreparedTargets.delete(targetId);
          this.activityTargets.delete(targetId);
          if (this.focusTarget === targetId) this.focusTarget = undefined;
          this.frames?.forget(targetId);
        }
      }
    });
    client.onClose(() => {
      // One that lives on keeps its pages: the next action connects to it again.
      if (this.client === client && !this.livesOn) this.resetState();
    });

    const targetOf = (sessionId?: string): string | undefined =>
      sessionId ? this.sessionToTarget.get(sessionId) : undefined;
    client.on(
      "Runtime.bindingCalled",
      (params: { name?: string }, sessionId?: string) => {
        void this.handleTabActivityBinding(params, sessionId).catch(
          () => undefined,
        );
      },
    );
    const pushConsole = (targetId: string, entry: ConsoleEntry) => {
      let buf = this.consoleBuf.get(targetId);
      if (!buf) {
        buf = [];
        this.consoleBuf.set(targetId, buf);
      }
      buf.push(entry);
      if (buf.length > EVENT_BUFFER_CAP)
        buf.splice(0, buf.length - EVENT_BUFFER_CAP);
    };

    client.on(
      "Runtime.consoleAPICalled",
      (
        params: {
          type?: string;
          args?: Array<{
            type?: string;
            value?: unknown;
            description?: string;
          }>;
        },
        sessionId?: string,
      ) => {
        const targetId = targetOf(sessionId);
        if (!targetId) return;
        const text = (params.args ?? [])
          .map((a) => {
            if (a.value !== undefined) {
              return typeof a.value === "string" ? a.value : safeJson(a.value);
            }
            return (a.description ?? a.type ?? "").split("\n")[0] ?? "";
          })
          .join(" ")
          .slice(0, 500);
        pushConsole(targetId, {
          ts: Date.now(),
          level: params.type === "warning" ? "warning" : (params.type ?? "log"),
          text,
        });
      },
    );
    client.on(
      "Runtime.exceptionThrown",
      (
        params: {
          exceptionDetails?: {
            text?: string;
            url?: string;
            lineNumber?: number;
            exception?: { description?: string };
          };
        },
        sessionId?: string,
      ) => {
        const targetId = targetOf(sessionId);
        if (!targetId) return;
        const d = params.exceptionDetails;
        const text = (
          d?.exception?.description ??
          d?.text ??
          "Uncaught exception"
        )
          .split("\n")
          .slice(0, 3)
          .join("\n");
        const where = d?.url
          ? `${d.url.split("/").pop()}:${d.lineNumber ?? "?"}`
          : undefined;
        pushConsole(targetId, {
          ts: Date.now(),
          level: "exception",
          text,
          source: where,
        });
      },
    );
    client.on(
      "Log.entryAdded",
      (
        params: {
          entry?: {
            level?: string;
            text?: string;
            source?: string;
            url?: string;
          };
        },
        sessionId?: string,
      ) => {
        const targetId = targetOf(sessionId);
        if (!targetId || !params.entry) return;
        pushConsole(targetId, {
          ts: Date.now(),
          level: params.entry.level ?? "info",
          text: (params.entry.text ?? "").slice(0, 500),
          source: params.entry.source,
        });
      },
    );

    /** Requests whose headers were told before the request itself. */
    const blind = new Set<string>();
    client.on(
      "Network.requestWillBeSent",
      (
        params: {
          requestId: string;
          type?: string;
          loaderId?: string;
          frameId?: string;
          request?: {
            url?: string;
            method?: string;
            postData?: string;
            hasPostData?: boolean;
          };
        },
        sessionId?: string,
      ) => {
        const targetId = targetOf(sessionId);
        if (!targetId) return;
        const url = params.request?.url ?? "";
        if (url.startsWith("data:")) return;
        const postData = params.request?.postData;
        const entry: NetworkEntry = {
          ts: Date.now(),
          requestId: params.requestId,
          method: params.request?.method ?? "GET",
          url,
          type: params.type,
          // A page's own request carries its loader's id, and a tab's own frame carries the tab's id.
          loader: params.loaderId,
          frame: params.frameId,
          ...(this.askedByPage(targetId, url, params.request?.method) ? { own: true } : {}),
          ...(blind.delete(params.requestId) ? { blind: true } : {}),
          ...(params.loaderId === params.requestId && params.frameId === targetId ? { main: true } : {}),
          ...(postData ? { postData: postData.slice(0, POST_DATA_CAP) } : {}),
          ...(params.request?.hasPostData && !postData ? { hasPostData: true } : {}),
        };
        let buf = this.networkBuf.get(targetId);
        let index = this.networkIndex.get(targetId);
        if (!buf || !index) {
          buf = [];
          index = new Map();
          this.networkBuf.set(targetId, buf);
          this.networkIndex.set(targetId, index);
        }
        buf.push(entry);
        index.set(params.requestId, entry);
        if (buf.length > EVENT_BUFFER_CAP) {
          for (const dropped of buf.splice(0, buf.length - EVENT_BUFFER_CAP)) {
            index.delete(dropped.requestId);
          }
        }
        // An empty loader means a background worker: the page is not built from
        // its script, and the browser never says that it has arrived.
        if (params.loaderId === "") return;
        let pending = this.inflight.get(targetId);
        if (!pending) {
          pending = new Set();
          this.inflight.set(targetId, pending);
        }
        pending.add(params.requestId);
        if (FILE_TYPES.has(params.type ?? "")) this.fileAt.set(targetId, entry.ts);
      },
    );
    client.on(
      "Network.responseReceived",
      (
        params: {
          requestId: string;
          response?: { status?: number; mimeType?: string };
        },
        sessionId?: string,
      ) => {
        const targetId = targetOf(sessionId);
        if (!targetId) return;
        const entry = this.networkIndex.get(targetId)?.get(params.requestId);
        if (entry) {
          entry.status = params.response?.status;
          entry.mime = params.response?.mimeType;
        }
      },
    );
    const settleRequest = (
      params: { requestId: string; errorText?: string; canceled?: boolean },
      sessionId?: string,
    ) => {
      const targetId = targetOf(sessionId);
      if (!targetId) return;
      this.inflight.get(targetId)?.delete(params.requestId);
      const entry = this.networkIndex.get(targetId)?.get(params.requestId);
      if (entry) {
        entry.finished = true;
        if (params.errorText && !params.canceled)
          entry.error = params.errorText;
      }
    };
    client.on("Network.requestWillBeSentExtraInfo", (params: { requestId: string; headers?: Record<string, string> }, sessionId?: string) => {
      if ((params.headers?.["Sec-Fetch-Mode"] ?? params.headers?.["sec-fetch-mode"]) !== "no-cors") return;
      const entry = this.networkIndex.get(targetOf(sessionId) ?? "")?.get(params.requestId);
      if (entry) entry.blind = true;
      else {
        if (blind.size >= 500) blind.delete(blind.values().next().value!);
        blind.add(params.requestId);
      }
    });
    const arrived = (params: { requestId: string }, sessionId?: string) => {
      const targetId = targetOf(sessionId) ?? "";
      const entry = this.networkIndex.get(targetId)?.get(params.requestId);
      if (!entry) return;
      entry.answeredAt = Date.now();
      if (FILE_TYPES.has(entry.type ?? "")) this.fileAt.set(targetId, entry.answeredAt);
    };
    client.on("Network.responseReceived", arrived);
    client.on("Network.dataReceived", arrived);
    client.on("Network.loadingFinished", arrived);
    client.on("Network.loadingFinished", settleRequest);
    client.on("Network.loadingFailed", settleRequest);
    client.on("Page.frameNavigated", (params: { frame?: { parentId?: string; loaderId?: string } }, sessionId?: string) => {
      const targetId = targetOf(sessionId);
      if (!targetId || !params.frame || params.frame.parentId) return;
      client.forgetSilence(sessionId!);
      this.navigatedAt.set(targetId, Date.now());
      // What the page before had asked for never gets its answer.
      const index = this.networkIndex.get(targetId);
      for (const id of this.inflight.get(targetId) ?? []) {
        if (index?.get(id)?.loader !== params.frame.loaderId) this.inflight.get(targetId)!.delete(id);
      }
    });
    client.on("Page.frameDetached", (params: { frameId?: string }, sessionId?: string) => {
      // A frame that was removed, or that shows another site and moved to a
      // process of its own: this page is not told how its requests ended.
      const targetId = targetOf(sessionId) ?? "";
      if (params.frameId === targetId) return;
      const index = this.networkIndex.get(targetId);
      for (const id of this.inflight.get(targetId) ?? []) {
        if (index?.get(id)?.frame === params.frameId) this.inflight.get(targetId)!.delete(id);
      }
    });

    // JS dialogs block every evaluate on the page, which would wedge the whole
    // loop, so each gets an answer at once. A message is confirmed and leaving
    // a page is allowed. A question ("Delete all?") gets Cancel, the answer that
    // changes nothing, and the same action sent again means yes.
    client.on(
      "Page.javascriptDialogOpening",
      (
        params: { type?: string; message?: string; defaultPrompt?: string },
        sessionId?: string,
      ) => {
        const asks = params.type === "confirm" || params.type === "prompt";
        const text = params.message ?? "";
        const again = !!this.actionKey && this.question?.key === this.actionKey && this.question.text === text;
        const accept = !isEnvTruthy(process.env.TAU_BROWSER_DISMISS_DIALOGS) && (!asks || again || this.acceptQuestions);
        this.question = asks && !accept ? { key: this.actionKey, text } : undefined;
        client
          .send(
            "Page.handleJavaScriptDialog",
            {
              accept,
              ...(params.type === "prompt"
                ? { promptText: params.defaultPrompt ?? "" }
                : {}),
            },
            sessionId,
            5_000,
          )
          .catch(() => undefined);
        const msg = (params.message ?? "").slice(0, 200);
        this.sessionNotes.push(
          params.type === "beforeunload"
            ? `The page warned that unsaved changes may be lost; ${accept ? "I left it all the same" : "I stayed on it"}.`
            : asks && !accept
            ? `The page asked: "${msg}". I pressed Cancel, so nothing happened yet. If the task calls for it, send the same action again to press OK.`
            : `A JavaScript ${params.type ?? "dialog"} appeared${msg ? `: "${msg}"` : ""} — ${accept ? "accepted (OK)" : "dismissed (Cancel)"}.`,
        );
      },
    );

    client.on("Page.windowOpen", ({ url = "" }: { url?: string }) => {
      this.outsideTab = this.actionAt > 0 && leadsOut(url) && !leadsOut(this.lastKnownUrl ?? "");
      if (this.outsideTab) this.askedOutside = url.slice(0, 200);
    });

    client.on("Input.dragIntercepted", (params: { data?: object }) => {
      this.dragData = params.data;
    });

    client.on("Page.fileChooserOpened", (params: { backendNodeId?: number }, sessionId?: string) => {
      this.fileBox = { node: params.backendNodeId, sessionId };
      this.evidence = true;
      if (this.uploading) return;
      this.sessionNotes.push(
        params.backendNodeId === undefined
          ? "The page asked for a file through a window that this tool cannot fill, so I closed it. Ask the user to choose the file."
          : "The page asks for a file here. Nothing was opened: use upload with this button's ref and the file's path.",
      );
    });

    client.on(
      "Browser.downloadWillBegin",
      (params: { guid?: string; suggestedFilename?: string }) => {
        if (params.guid) {
          this.downloadNames.set(
            params.guid,
            params.suggestedFilename ?? "download",
          );
        }
      },
    );
    client.on(
      "Browser.downloadProgress",
      (params: { guid?: string; state?: string }) => {
        if (!params.guid || params.state === "inProgress") return;
        const name = this.downloadNames.get(params.guid);
        if (name === undefined) return;
        this.downloadNames.delete(params.guid);
        if (params.state === "completed") {
          const where = this.downloadDir
            ? ` → ${resolvePath(this.downloadDir, name)}`
            : " (in the browser download folder)";
          this.sessionNotes.push(`Download finished: ${name}${where}`);
        } else {
          this.sessionNotes.push(`Download of ${name} was canceled or failed.`);
        }
      },
    );
  }

  /** Returns and clears pending browser-session notes for outcome warnings. */
  drainSessionNotes(): string[] {
    if (this.sessionNotes.length === 0) return [];
    const notes = this.sessionNotes.slice(-8);
    this.sessionNotes = [];
    return notes;
  }

  private installExitHook(): void {
    if (this.exitHookInstalled) return;
    this.exitHookInstalled = true;
    process.once("exit", () => {
      if (
        this.mode === "spawned" &&
        this.child &&
        this.child.exitCode === null &&
        !isEnvTruthy(process.env.TAU_BROWSER_KEEP_OPEN)
      ) {
        try {
          this.child.kill();
        } catch {
          // Best-effort cleanup.
        }
      }
    });
  }

  /** What belongs to a connection to the browser, and not to its pages. */
  private forgetConnection(): void {
    this.client = undefined;
    this.sessions.clear();
    this.sessionPromises.clear();
    this.sessionToTarget.clear();
    this.fullyPreparedTargets.clear();
    this.activityTargets.clear();
    this.stealthTargets.clear();
    this.frames = undefined;
    this.focusTarget = undefined;
    this.releasedTarget = undefined;
    this.casting = false;
    this.doors.clear();
    this.drawing = undefined;
    this.question = undefined;
    this.inflight.clear();
    this.pointer.forget();
  }

  private resetState(): void {
    this.forgetConnection();
    this.child = undefined;
    this.address = undefined;
    this.sizes.clear();
    this.activityBindingName = createTabActivityBindingName();
    this.activeTargetId = undefined;
    this.cachedElements.clear();
    this.cachedElementsTargetId = undefined;
    this.cachedElementsFrameId = undefined;
    // A reconnect to an existing Chrome page must reject any registry injected
    // by an earlier BrowserSession. The global id allocator intentionally does
    // not rewind, so old numeric refs cannot be recycled within this process.
    this.refRegistryKey = createRefRegistryKey();
    this.stealthScript = undefined;
    this.cachedUserAgent = undefined;
    this.earlierElements.clear();
    this.picture = undefined;
    this.tabOrder = [];
    this.usedTabs = [];
    this.openedTab = undefined;
    this.navigatedAt.clear();
    this.fileAt.clear();
    this.unfinished = 0;
    this.unanswered = false;
    this.codeWaitedFor = -1;
    this.noPictureBefore = 0;
    this.consoleBuf.clear();
    this.networkBuf.clear();
    this.networkIndex.clear();
    this.sessionNotes = [];
    this.downloadDir = undefined;
    this.downloadNames.clear();
    // Tab-scoped state dies with the browser; the step counter does not, so
    // vision tokens stay unique for the whole process. Watch conditions are the
    // caller's intent and survive a reopen, but their cursor cannot.
    this.tabOwners.clear();
    this.failureStreak.clear();
    this.headless = false;
    this.lastRead = undefined;
    this.watchCursor = 0;
    this.actionChain = Promise.resolve();
  }
}

let singleton: BrowserSessionService | undefined;

export function getBrowserSession(): BrowserSessionService {
  if (!singleton) singleton = new BrowserSessionService();
  return singleton;
}

export type { BrowserSessionService };
