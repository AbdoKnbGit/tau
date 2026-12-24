/**
 * SVG path data as strokes of a held mouse.
 *
 * Run: bun run src/services/browser/strokes.test.ts
 */
import assert from "node:assert/strict";
import { stopsOf, strokesOf, type Spot } from "./strokes.js";

const drawn = (path: string, fine = 0.3): Spot[][] => {
  const strokes = strokesOf(path, fine);
  assert.ok(Array.isArray(strokes), JSON.stringify(strokes));
  return strokes;
};
const wrong = (path: string): string => {
  const strokes = strokesOf(path, 0.3);
  assert.ok("error" in strokes, `"${path}" was read`);
  return strokes.error;
};
const flat = (path: string) => drawn(path).map((stroke) => stroke.map(({ x, y }) => [Math.round(x * 100) / 100, Math.round(y * 100) / 100]));
const highest = (path: string) => Math.max(...drawn(path)[0]!.map(({ y }) => y));
const ends = (path: string) => flat(path).map((stroke) => [stroke[0], stroke.at(-1)]);

let passed = 0;
const failures: string[] = [];
function test(name: string, run: () => void): void {
  try {
    run();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`  FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

test("every M begins a new stroke", () => {
  assert.deepEqual(flat("M10 10 L90 40 M20 60 L50 60 L50 90"), [[[10, 10], [90, 40]], [[20, 60], [50, 60], [50, 90]]]);
});

test("small letters count from where the pen is, further pairs repeat the command", () => {
  assert.deepEqual(flat("m10,10 20,0 0,20 l-20 0 m5 5 h10 v-10 H0 V0"), [
    [[10, 10], [30, 10], [30, 30], [10, 30]],
    [[15, 35], [25, 35], [25, 25], [0, 25], [0, 0]],
  ]);
});

test("Z goes back to the start, and what follows begins there", () => {
  assert.deepEqual(flat("M10 10 h20 v20 z l5 5"), [[[10, 10], [30, 10], [30, 30], [10, 10]], [[10, 10], [15, 15]]]);
});

test("a stroke without any length is a dot, a lone M is nothing", () => {
  assert.deepEqual(flat("M5 5 h0 M8 8 z M9 9"), [[[5, 5], [5, 5]], [[8, 8], [8, 8]]]);
  assert.match(wrong("M9 9"), /draws nothing/);
});

test("curves pass where they should and end exactly", () => {
  assert.deepEqual(ends("M0 0 C0 100 100 100 100 0 M0 0 Q50 100 100 0"), [[[0, 0], [100, 0]], [[0, 0], [100, 0]]]);
  assert.ok(Math.abs(highest("M0 0 C0 100 100 100 100 0") - 75) < 0.5);
  assert.ok(Math.abs(highest("M0 0 Q50 100 100 0") - 50) < 0.5);
});

test("S and T go on smoothly from the curve before them, and from nothing else", () => {
  const deepest = (path: string) => Math.min(...drawn(path)[0]!.map(({ y }) => y));
  assert.ok(Math.abs(deepest("M0 0 C0 100 100 100 100 0 S200 -100 200 0") + 75) < 0.5);
  assert.ok(Math.abs(deepest("M0 0 Q50 100 100 0 T200 0") + 50) < 0.5);
  assert.equal(deepest("M0 0 L100 0 T200 0"), 0);
});

test("a circle of two arcs is round, whichever way it turns", () => {
  for (const turn of ["1 0", "1 1"]) {
    const [circle] = drawn(`M50 100 a50 50 0 ${turn} 100 0 a50 50 0 ${turn} -100 0`);
    for (const { x, y } of circle!) assert.ok(Math.abs(Math.hypot(x - 100, y - 100) - 50) < 0.001, `${x},${y}`);
    assert.ok(circle!.length > 20 && circle!.length < 60, `${circle!.length} points`);
  }
  // Clockwise on a screen means over the top when it starts at the left.
  assert.ok(drawn("M50 100 A50 50 0 0 1 150 100")[0]!.every(({ y }) => y <= 100.001));
  assert.ok(drawn("M50 100 A50 50 0 0 0 150 100")[0]!.every(({ y }) => y >= 99.999));
});

test("an arc too small for its ends grows, a flat one is a line, a turned one keeps its ends", () => {
  assert.ok(Math.abs(highest("M0 0 A10 10 0 0 0 100 0") - 50) < 0.5);
  assert.deepEqual(flat("M0 0 A0 10 0 0 1 100 0"), [[[0, 0], [100, 0]]]);
  assert.deepEqual(ends("M10 10 A40 20 30 1 0 60 30"), [[[10, 10], [60, 30]]]);
  assert.match(wrong("M10 10 A40 20 30 1 0 10 10"), /draws nothing/);
});

test("tightly written icons are read like others", () => {
  // The envelope found in many icon sets.
  assert.deepEqual(
    flat("M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z").map((stroke) => stroke.length > 1),
    [true, true],
  );
  assert.deepEqual(ends("M3 8l7.89 5.26a2 2 0 002.22 0L21 8"), [[[3, 8], [21, 8]]]);
  assert.deepEqual(flat("M1-2.5.5.5l1e1-5"), [[[1, -2.5], [0.5, 0.5], [10.5, -4.5]]]);
});

test("finer asks for more points, straight lines never do", () => {
  assert.ok(drawn("M0 0 C0 100 100 100 100 0", 0.05)[0]!.length > drawn("M0 0 C0 100 100 100 100 0", 0.5)[0]!.length);
  assert.equal(drawn("M0 0 L1000 1000", 0.01)[0]!.length, 2);
});

const told = (stops: Array<Spot & { shapes: boolean }>) => stops.map(({ x, y, shapes }) => `${Math.round(x * 10) / 10},${Math.round(y * 10) / 10}${shapes ? "!" : ""}`).join(" ");

test("long lines get stops on the way, and the mouse slows down where they turn or end", () => {
  assert.equal(told(stopsOf([{ x: 0, y: 0 }, { x: 30, y: 0 }, { x: 30, y: 40 }], 15)), "15,0 28,0 29,0 30,0! 30,13.3 30,26.7 30,33! 30,38 30,39 30,40!");
});

test("it does not slow down in a curve, nor in a line too short for it", () => {
  const [circle] = drawn("M50 100 a50 50 0 1 0 100 0", 0.4);
  assert.equal(stopsOf(circle!, 15).filter(({ shapes }) => !shapes).length, 2, "only before the end");
  assert.equal(told(stopsOf([{ x: 0, y: 0 }, { x: 8, y: 0 }, { x: 0, y: 0 }], 15)), "8,0! 0,0!");
  assert.equal(told(stopsOf([{ x: 5, y: 5 }, { x: 5, y: 5 }], 15)), "5,5!");
});

test("what cannot be read is named, and never read for ever", () => {
  assert.match(wrong("10,10 90,40"), /cannot be read from "10,10 90,40" on.*M10 10 L90 40/);
  assert.match(wrong("L10 10"), /from "L10 10"/);
  assert.match(wrong("M10 10 L90"), /from "L90"/);
  assert.match(wrong("M10 10 L90 forty"), /from "L90 forty"/);
  assert.match(wrong("M10 10 L20 20 Z 30 30"), /from "30 30"/);
  assert.match(wrong("M10 10 A5 5 0 2 1 20 20"), /from "A5 5 0 2 1 20 20"/);
  assert.match(wrong("M10 10 X20 20"), /from "X20 20"/);
  assert.match(wrong("C:/drawings/house.svg"), /from "C:\/drawings\/house.svg"/);
  for (const nothing of ["", "  ", " , "]) assert.match(wrong(nothing), /draws nothing/);
});

test("absurd sizes stay small", () => {
  const started = Date.now();
  assert.ok(drawn("M0 0 C1e9 1e9 -1e9 1e9 0 0 A1e9 1e9 0 1 1 5 5 Q1e9 -1e9 9 9").flat().length < 4_000);
  assert.ok(drawn("M0 0" + " l1 1".repeat(20_000)).flat().length === 20_001);
  assert.ok(Date.now() - started < 3_000);
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length > 0) process.exit(1);
