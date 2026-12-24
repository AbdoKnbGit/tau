/**
 * Recording and replay: the two halves that make a flow worth saving.
 *
 * Kept out of the tool so both can be exercised without a browser. The replay
 * side takes the session through a narrow interface for the same reason — the
 * interesting failures here are "the label moved", "the label is now
 * ambiguous", "the step was never replayable", and none of them need Chromium
 * to reproduce.
 *
 * The rule that makes replay honest: never fall back to a positional guess. A
 * replay that clicks the third button because the second one vanished is worse
 * than one that stops and says which step no longer matches.
 */

import { targetFromElement, type FlowStep } from "./flows.js";
import {
  containsFlowSecret,
  isPreparedFlowStep,
  isSensitiveFlowField,
  validateFlowStep,
  type FlowFieldMetadata,
} from "./flowSafety.js";

/** The element shape the observation cache hands back. */
export interface ObservedElementLike extends FlowFieldMetadata {
  id: number;
  text?: string;
  aria?: string;
  placeholder?: string;
  tag?: string;
  role?: string;
}

export interface ActionOutcomeLike {
  ok: boolean;
  error?: string;
  reason?: string;
}

/** The slice of the browser session a replay needs. */
export interface FlowSessionLike {
  navigate(url: string, signal?: AbortSignal): Promise<void>;
  click(
    target: { ref?: number; text?: string; nth?: number },
    signal?: AbortSignal,
  ): Promise<ActionOutcomeLike>;
  fill(ref: number, value: string, signal?: AbortSignal): Promise<ActionOutcomeLike>;
  typeText(text: string, submit: boolean, signal?: AbortSignal): Promise<ActionOutcomeLike>;
  press(key: string, signal?: AbortSignal, holdMs?: number): Promise<ActionOutcomeLike>;
  scroll(
    options: { direction?: string; amount?: number; ref?: number },
    signal?: AbortSignal,
  ): Promise<ActionOutcomeLike>;
  waitAction(
    options: { ms?: number; selector?: string; text?: string; gone?: boolean },
    signal?: AbortSignal,
  ): Promise<ActionOutcomeLike>;
  dismissOverlay(signal?: AbortSignal): Promise<ActionOutcomeLike>;
  reload(hard: boolean, signal?: AbortSignal): Promise<void>;
  goBack(signal?: AbortSignal): Promise<void>;
  goForward(signal?: AbortSignal): Promise<void>;
  switchFrame?(ref?: number, signal?: AbortSignal): Promise<ActionOutcomeLike>;
  observe(
    signal?: AbortSignal,
  ): Promise<{ observation: { interactive_elements: ObservedElementLike[] } }>;
}

/** The action shape the tool records from, structurally typed to avoid coupling. */
export interface RecordableAction {
  action: string;
  ref?: number;
  text?: string;
  url?: string;
  value?: string;
  key?: string;
  submit?: boolean;
  direction?: string;
  amount?: number;
  ms?: number;
  selector?: string;
  gone?: boolean;
  x?: number;
  double?: boolean;
  button?: string;
}

/** Actions worth writing into a replayable flow. */
export const RECORDABLE_ACTIONS: ReadonlySet<string> = new Set([
  "navigate",
  "click",
  "fill",
  "type",
  "press",
  "scroll",
  "dismiss",
  "wait",
  "reload",
  "back",
  "forward",
  "frame",
]);

/** Printable key presses can carry a credential one character at a time. */
function printablePress(key: string | undefined): boolean {
  const keys = key?.trim().replace(/(\S)\s*\+\s*(?=\S)/g, "$1+").split(/\s+/) ?? [];
  return keys.some(printableKey);
}

function printableKey(key: string): boolean {
  const parts = key.split("+").map(part => part.trim()).filter(Boolean);
  if (!parts.length) return key.includes("+");
  if (parts.some(part => /^(?:ctrl|control|alt|option|meta|cmd|command|win)$/i.test(part))) return false;
  const main = parts.filter(part => !/^shift$/i.test(part));
  return main.length === 1 && (Array.from(main[0]!).length === 1 || /^space$/i.test(main[0]!));
}

/**
 * Turns a successful action into a step that can run again later. A ref is an
 * id from one observation of one page, so it is resolved to the label it stood
 * for; with no label the step is recorded as explicitly unreplayable rather
 * than as a guess.
 */
export function buildStepFromAction(
  input: RecordableAction,
  element: ObservedElementLike | undefined,
  /** The observation the ref came from, so a repeated label keeps its ordinal. */
  siblings?: ObservedElementLike[],
  /** The focused input BEFORE a type action. Never includes its value. */
  focusedField?: FlowFieldMetadata,
): FlowStep | null {
  if (!RECORDABLE_ACTIONS.has(input.action)) return null;
  const action = input.action as FlowStep["action"];
  if (action === "press" && printablePress(input.key) && (!focusedField || isSensitiveFlowField(focusedField))) {
    return { action, unreplayable: "sensitive input was excluded from the recording" };
  }
  if (action === "click" && input.ref === undefined && !input.text) {
    return { action, unreplayable: "a click by position has no label to find it by" };
  }
  if (action === "click" && (input.double || input.key || input.ms || (input.button && input.button !== "left"))) {
    return { action, unreplayable: "a double, held, right or modified click cannot be replayed by label alone" };
  }
  if (action === "type" && !focusedField) {
    return { action, unreplayable: "the focused field could not be inspected before typing" };
  }
  const field = action === "type" ? focusedField : element;
  if (
    ((action === "fill" || action === "type") && isSensitiveFlowField(field)) ||
    [input.value, input.text, input.url].some(value => typeof value === "string" && containsFlowSecret(value))
  ) {
    return { action, unreplayable: "sensitive input was excluded from the recording" };
  }
  if (input.ref !== undefined) {
    if (!element) {
      return {
        action,
        unreplayable: `@${input.ref} could not be resolved to a label when it was recorded`,
      };
    }
    const resolved = targetFromElement(element, siblings);
    if (resolved.unreplayable) {
      return { action, unreplayable: resolved.unreplayable };
    }
    return {
      action,
      target: resolved.target,
      ...(input.value !== undefined ? { value: input.value } : {}),
      ...(input.direction ? { direction: input.direction } : {}),
      ...(input.amount !== undefined ? { amount: input.amount } : {}),
    };
  }
  return {
    action,
    ...(input.text && (action === "click" || action === "wait" || action === "type")
      ? action === "click"
        ? { target: { text: input.text } }
        : { text: input.text }
      : {}),
    ...(input.url ? { url: input.url } : {}),
    ...(input.value !== undefined ? { value: input.value } : {}),
    ...(input.key ? { key: input.key } : {}),
    ...(input.submit ? { submit: true } : {}),
    ...(input.direction ? { direction: input.direction } : {}),
    ...(input.amount !== undefined ? { amount: input.amount } : {}),
    ...(input.ms !== undefined ? { ms: input.ms } : {}),
    ...(input.selector ? { selector: input.selector } : {}),
    ...(input.gone ? { gone: true } : {}),
  };
}

/**
 * Finds the element a recorded step refers to. Exact label first, then a single
 * unambiguous contained match — never a positional guess.
 */
export async function resolveRecordedTarget(
  session: FlowSessionLike,
  step: FlowStep,
  signal?: AbortSignal,
): Promise<{ ref: number } | { error: string }> {
  const label = (step.target?.text ?? step.target?.label ?? "").trim();
  if (!label) return { error: "the step has no text or label to search for" };
  const wanted = label.toLowerCase();
  const { observation } = await session.observe(signal);
  const elements = observation.interactive_elements;
  const normalize = (value?: string) => (value ?? "").trim().toLowerCase();
  const nth = step.target?.nth;
  /**
   * Strict on purpose. Falling back to "the first one" is how a replay clicks
   * the wrong row and reports success; the ordinal recorded at capture time is
   * the only sanctioned way to pick among identical labels.
   */
  const pick = (matches: ObservedElementLike[], kind: string) => {
    // An ordinal was recorded because the label was repeated. If the page no
    // longer has that many, the page changed — say so instead of clicking the
    // survivor as though nothing happened.
    if (nth) {
      if (matches[nth - 1]) return { ref: matches[nth - 1]!.id };
      return {
        error: `"${label}" was recorded as ${kind} #${nth} but only ${matches.length} now match`,
      };
    }
    if (matches.length === 1) return { ref: matches[0]!.id };
    return {
      error: `"${label}" now matches ${matches.length} elements, so the step is ambiguous`,
    };
  };
  const exact = elements.filter(
    element =>
      normalize(element.text) === wanted ||
      normalize(element.aria) === wanted ||
      normalize(element.placeholder) === wanted,
  );
  if (exact.length > 0) return pick(exact, "match");
  const partial = elements.filter(
    element =>
      normalize(element.text).includes(wanted) ||
      normalize(element.aria).includes(wanted) ||
      normalize(element.placeholder).includes(wanted),
  );
  if (partial.length > 0) return pick(partial, "partial match");
  // Names are read more exactly than when older flows were recorded, so one may
  // differ in signs, spaces or invisible characters only.
  const letters = (value?: string) => normalize(value).normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, "");
  const alike = letters(label) ? elements.filter(element => [element.text, element.aria, element.placeholder].some(value => letters(value) === letters(label))) : [];
  if (alike.length > 0) return pick(alike, "match");
  return { error: `nothing on the page matches "${label}"` };
}

export type ReplayOutcome = { ok: true } | { ok: false; error: string };

/** Replays one recorded step, or explains precisely why it no longer applies. */
export async function replayStep(
  session: FlowSessionLike,
  step: FlowStep,
  signal?: AbortSignal,
): Promise<ReplayOutcome> {
  const prepared = isPreparedFlowStep(step);
  const problem = validateFlowStep(step, prepared);
  if (problem) return { ok: false, error: problem };
  if (!prepared && [step.value, step.text].some(value => value?.includes("{{") || value?.includes("}}"))) {
    return { ok: false, error: "Flow parameters must be resolved by complete replay preflight first." };
  }
  if (step.unreplayable) {
    return { ok: false, error: "recorded as unreplayable; re-record this step" };
  }
  const fail = (outcome: ActionOutcomeLike): ReplayOutcome => ({
    ok: false,
    error: outcome.error ?? outcome.reason ?? "the action did not succeed",
  });
  try {
    switch (step.action) {
    case "navigate": {
      if (!step.url) return { ok: false, error: "the step has no url" };
      await session.navigate(step.url, signal);
      return { ok: true };
    }
    case "click": {
      if (!step.target?.text && !step.target?.label) {
        return { ok: false, error: "the step has no clickable label" };
      }
      // Resolved through an observation rather than clicked by text directly:
      // an in-page text click silently takes the first match, which is the one
      // thing a replay must never do.
      const resolved = await resolveRecordedTarget(session, step, signal);
      if ("error" in resolved) return { ok: false, error: resolved.error };
      const outcome = await session.click({ ref: resolved.ref }, signal);
      return outcome.ok ? { ok: true } : fail(outcome);
    }
    case "fill": {
      const resolved = await resolveRecordedTarget(session, step, signal);
      if ("error" in resolved) return { ok: false, error: resolved.error };
      const outcome = await session.fill(resolved.ref, step.value ?? "", signal);
      return outcome.ok ? { ok: true } : { ok: false, error: "the fill action did not succeed" };
    }
    case "type": {
      const outcome = await session.typeText(step.text ?? "", step.submit ?? false, signal);
      return outcome.ok ? { ok: true } : { ok: false, error: "the type action did not succeed" };
    }
    case "press": {
      const outcome = await session.press(step.key ?? "Enter", signal, step.ms);
      return outcome.ok ? { ok: true } : fail(outcome);
    }
    case "scroll": {
      const resolved = step.target ? await resolveRecordedTarget(session, step, signal) : undefined;
      if (resolved && "error" in resolved) return { ok: false, error: resolved.error };
      const outcome = await session.scroll(
        {
          ...(resolved ? { ref: resolved.ref } : {}),
          ...(step.direction ? { direction: step.direction } : {}),
          ...(step.amount !== undefined ? { amount: step.amount } : {}),
        },
        signal,
      );
      return outcome.ok ? { ok: true } : fail(outcome);
    }
    case "wait": {
      const outcome = await session.waitAction(
        {
          ...(step.ms !== undefined ? { ms: step.ms } : {}),
          ...(step.selector ? { selector: step.selector } : {}),
          ...(step.text ? { text: step.text } : {}),
          ...(step.gone ? { gone: true } : {}),
        },
        signal,
      );
      return outcome.ok ? { ok: true } : fail(outcome);
    }
    case "dismiss": {
      const outcome = await session.dismissOverlay(signal);
      return outcome.ok ? { ok: true } : fail(outcome);
    }
    case "reload":
      await session.reload(false, signal);
      return { ok: true };
    case "back":
      await session.goBack(signal);
      return { ok: true };
    case "forward":
      await session.goForward(signal);
      return { ok: true };
    case "frame": {
      if (!session.switchFrame) return { ok: false, error: "this browser session cannot replay frame changes" };
      let ref: number | undefined;
      if (step.target) {
        const resolved = await resolveRecordedTarget(session, step, signal);
        if ("error" in resolved) return { ok: false, error: resolved.error };
        ref = resolved.ref;
      }
      const outcome = await session.switchFrame(ref, signal);
      return outcome.ok ? { ok: true } : fail(outcome);
    }
    default:
      return { ok: false, error: `no replay support for "${step.action}"` };
    }
  } catch {
    // Browser/backend errors can include typed values. The caller still knows
    // which step failed without persisting or printing those values.
    return { ok: false, error: "the browser action failed while replaying this step" };
  }
}
