/**
 * Which row of a list is meant after the page has changed it.
 *
 * Run: bun run src/services/browser/pageRows.test.ts
 */
import assert from "node:assert/strict";
import { PAGE_ROWS_JS } from "./pageRows.js";

type Row = { tagName: string; isConnected: boolean; words: string };
type Found = { row?: Row; changed?: boolean; none?: boolean };
type Seen = [row: Row, words: string, place: number];
const { tauRowNow, tauNames } = new Function(`${PAGE_ROWS_JS}; return { tauRowNow, tauNames };`)() as {
  tauRowNow(row: Row, rows: Row[], was: string, others: Seen[], says: (row: Row) => string): Found;
  tauNames(text: string): Set<string>;
};

const made = (words: string): Row => ({ tagName: "LI", isConnected: true, words });
/**
 * Looks at a list, changes it, and tells what the row at `place` says then: "-" when
 * it has gone, "?" when its words do not tell it from others. With `stay` the rows
 * are the same elements that say something else, otherwise all are made anew.
 */
function after(before: string[], place: number, now: string[], stay: boolean): string {
  const rows = before.map(made);
  const seen = rows.map((row, i): Seen => [row, before[i]!, i]);
  const later = now.map((words, i) => (stay && rows[i]) || made(words));
  if (stay) later.forEach((row, i) => (row.words = now[i]!));
  for (const row of rows) row.isConnected = later.includes(row);
  const found = tauRowNow(rows[place]!, later, before[place]!, seen.filter((_, i) => i !== place), (row) => row.words);
  return found.none ? "?" : found.row ? found.row.words + (found.changed ? " (changed)" : "") : "-";
}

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
/** The same must hold for rows that stay and for rows that are made anew. */
const both = (before: string[], place: number, now: string[], expected: string) => {
  for (const stay of [true, false]) assert.equal(after(before, place, now, stay), expected, stay ? "rows that stay" : "rows made anew");
};
const MAILS = ["Ann lunch", "Bob invoice", "Cid holiday", "Dan report"];

test("a row is found where it stands now", () => {
  both(MAILS, 1, MAILS, "Bob invoice");
  both(MAILS, 1, ["Zoe new", ...MAILS], "Bob invoice");
  both(MAILS, 1, [...MAILS].reverse(), "Bob invoice");
  both(MAILS, 3, MAILS.slice(2), "Dan report");
});

test("a row that has gone is not replaced by the one in its place", () => {
  both(MAILS, 1, ["Ann lunch", "Cid holiday", "Dan report"], "-");
  both(MAILS, 1, ["Ann lunch", "Zoe new", "Cid holiday", "Dan report"], "-");
  both(MAILS, 1, [], "-");
});

test("a row that says a part of it is the same one, unless that is only half", () => {
  both(["Ann Lane order", "Bob Hill order", "Cid Road order"], 1, ["Zoe Way order", "Ann Lane order", "Bob Hill order paid", "Cid Road order"], "Bob Hill order paid (changed)");
  both(MAILS, 1, ["Ann lunch", "Bob photos", "Cid holiday", "Dan report"], "-");
});

test("what another row said before is never taken for it", () => {
  both(["Ann Bob Cid", "Ann Bob Dan", "Eve Fay Gus"], 0, ["Ann Bob Dan", "Eve Fay Gus"], "-");
});

test("rows that say the same cannot be told apart by their words", () => {
  both(["Free seat", "Free seat", "Free seat"], 1, ["Free seat", "Free seat", "Free seat"], "?");
});

test("a number is a value: it changes, and the row is the same", () => {
  assert.deepEqual([...tauNames("Like 5")], ["like"]);
  assert.deepEqual([...tauNames("1.2K 300 12:30")], []);
  assert.deepEqual([...tauNames("Bob 5 ~~ photo.jpg")], ["bob"]);
  both(["Ann 3 votes", "Bob 5 votes", "Cid 9 votes"], 1, ["Cid 9 votes", "Bob 6 votes", "Ann 3 votes"], "Bob 6 votes (changed)");
});

test("rows of numbers only count as the same while the others stay", () => {
  assert.equal(after(["1", "2", "3", "4"], 1, ["1", "7", "3", "4"], true), "?");
  assert.equal(after(["1", "2", "3", "4"], 1, ["9", "1", "2", "3"], true), "2");
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length > 0) process.exit(1);
