/**
 * The mouse as the person at the window sees it: what the browser is told to draw.
 *
 * Run: bun run src/services/browser/shownPointer.test.ts
 */
import assert from "node:assert/strict";
import { ShownPointer } from "./shownPointer.js";

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** A browser that keeps a list of what it was told. */
function watched(answer?: object) {
  const told: Array<{ method: string; at?: [number, number]; pressing?: boolean; page: string }> = [];
  const pointer = new ShownPointer(async (method, params, page) => {
    const quad = params.quad as number[] | undefined, color = params.color as { r: number } | undefined;
    told.push({ method, page, ...(quad ? { at: [quad[0]!, quad[1]!], pressing: color!.r > 200 } : {}) });
    return method === "Page.getLayoutMetrics" ? answer : undefined;
  });
  return { pointer, drawn: () => told.filter(({ at }) => at), methods: () => told.map(({ method }) => method) };
}

let passed = 0;
async function test(name: string, run: () => Promise<void>): Promise<void> {
  await run();
  passed++;
  console.log(`  ok  ${name}`);
}

await test("it glides to the spot, turns to the pressing colour at once, and back a moment after", async () => {
  const { pointer, drawn, methods } = watched();
  await pointer.glide("a", 100, 50);
  await pointer.glide("a", 300, 150);
  assert.deepEqual(methods().filter((method) => /enable/.test(method)), ["DOM.enable", "Overlay.enable"]);
  const way = drawn().slice(-8).map(({ at }) => at![0]);
  assert.ok(way[0]! > 100 && way.every((x, i) => !i || x > way[i - 1]!) && way.at(-1) === 300, String(way));
  pointer.hold("a", 300, 150);
  assert.deepEqual(drawn().at(-1), { method: "Overlay.highlightQuad", page: "a", at: [300, 150], pressing: true });
  pointer.release();
  assert.equal(drawn().at(-1)!.pressing, true);
  await sleep(260);
  assert.equal(drawn().at(-1)!.pressing, false);
  await pointer.hide();
});

await test("the user's zoom and the scale of the display are both taken into account", async () => {
  const { pointer, drawn } = watched({ cssLayoutViewport: { clientWidth: 800 }, layoutViewport: { clientWidth: 1800 }, cssVisualViewport: { zoom: 1.5 } });
  await pointer.glide("a", 300, 100);
  // Drawn by the browser at 1.5 (display) times 1.5 (once too often): 675, which is 300 times 2.25.
  assert.deepEqual(drawn().at(-1)!.at, [300, 100]);
  await pointer.hide();
});

await test("a page zoomed with two fingers is shifted under the arrow", async () => {
  const { pointer, drawn } = watched({ cssLayoutViewport: { clientWidth: 1200 }, layoutViewport: { clientWidth: 1200 }, cssVisualViewport: { zoom: 1, scale: 1.5, offsetX: 100, offsetY: 40 } });
  await pointer.glide("a", 300, 100);
  assert.deepEqual(drawn().at(-1)!.at, [300, 90]);
  await pointer.hide();
});

await test("a press on the way stops the glide", async () => {
  const { pointer, drawn } = watched();
  await pointer.glide("a", 0, 0);
  const late = pointer.glide("a", 800, 600);
  await sleep(40);
  pointer.hold("a", 20, 20);
  const until = drawn().length;
  await late;
  assert.equal(drawn().length, until);
  await pointer.hide();
});

await test("it is taken away for a picture and comes back, and a tab without it needs nothing", async () => {
  const { pointer, drawn, methods } = watched();
  assert.equal(await pointer.hide(), false);
  assert.deepEqual(methods(), []);
  await pointer.glide("a", 10, 20);
  assert.equal(await pointer.hide(), true);
  assert.equal(methods().at(-1), "Overlay.hideHighlight");
  assert.equal(await pointer.hide(), false);
  pointer.back();
  assert.deepEqual(drawn().at(-1)!.at, [10, 20]);
  // A picture of another page has nothing to wait for, and the arrow stays where it is.
  const told = methods().length;
  assert.equal(await pointer.hide("b"), false);
  assert.equal(methods().length, told);
  await pointer.glide("b", 5, 5);
  assert.ok(methods().includes("Overlay.hideHighlight") && drawn().at(-1)!.page === "b");
  await pointer.hide();
});

await test("nothing is sent once the browser is gone", async () => {
  const { pointer, methods } = watched();
  await pointer.glide("a", 10, 20);
  pointer.hold("a", 10, 20);
  pointer.release();
  void pointer.glide("a", 500, 500);
  pointer.forget();
  const sent = methods().length;
  pointer.back();
  await sleep(300);
  assert.equal(methods().length, sent);
});

console.log(`${passed} passed, 0 failed`);
