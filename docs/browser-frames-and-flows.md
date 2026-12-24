# Browser frames and reusable flows

`observe` lists visible iframe elements with ordinary refs. Enter one with
`{ "action": "frame", "ref": 123 }`. Reads, evaluation, element actions and uploads
then use that document, including cross-origin frames. Enter another iframe ref
to go deeper. `{ "action": "frame" }` returns directly to the top document.

Frame selection belongs to its tab. Navigation invalidates document refs; observe
again before acting. When the selected frame closes, as after a payment or an
accepted cookie message, the result says so and work goes on in the frame or page
that held it. An action meant for the closed frame is not carried out there.
Click a field before typing: keyboard input is refused when the selected frame
does not have actual browser focus. Screenshots and PDFs cover the whole tab;
an element screenshot translates its frame-local crop into the tab.

Pointer actions account for iframe borders, nested offsets and axis-aligned
scaling, and bring the part of a large frame that holds the target into the
window. Covered, detached, rotated or perspective-transformed frame geometry
fails explicitly rather than guessing coordinates.

## Positions

`x` and `y` name what the last screenshot shows at that place. When the page has
scrolled since, made room for a message, or got a window of another size, the
spot is followed and brought back on screen if necessary, and the result says so.
What the page itself moved is followed too: a card, a mail that slid down under a
new one, a piece or an empty square on a board that was turned. Only what the
tool's own press or drag moved leaves its place: then the place is meant. After
the model's own `scroll`, positions mean the new view. Nothing is pressed when
the spot cannot be known any more, because what was there has closed, is covered
or was laid out anew; the result asks for a new screenshot.

`drag` picks a thing up first and then brings its goal on screen when the two are
too far apart for one window.

## Rows that change

A list can be sorted, get a new row, or be drawn anew between the look and the
press, and "Archive" stands in every row. A ref therefore stands for the row it
was listed in, told by the words of that row; numbers in it may change. When the
row stands elsewhere now, or was built anew, it is pressed there, and the result
says so. When it has gone, or its button is called something else by now, nothing
is pressed. What buys or deletes is followed only when its row says exactly what
it said. All steps of one reply are meant for the list that stood before it, so
several rows can be handled in one go. The same holds for `x` and `y`, only that
what buys or deletes is not pressed by its place once it has moved: the result
asks for its ref.

## Another tab, a dropped connection

When the tab of the last action has closed, or the user or another agent went to
another one, what was meant for that page is not done in the page that is in front
now. The result shows that page, and the same action again means it.

A computer that sleeps cuts the connection while the browser lives on. The next
action connects to the same window again: refs, the last screenshot, the selected
frame and what was typed stay. What was under way when the connection dropped is
reported and never pressed twice.

## Drawing

`drag` with a `path` draws with the held mouse, for signatures, drawing apps and
areas on a map. The path is SVG path data in the same pixels as `x` and `y`, so
in those of the last screenshot; each `M` lifts the mouse. One call draws any
number of strokes:

```json
{ "action": "drag", "path": "M100 200 L200 120 L300 200 Z M120 200 V300 H280 V200" }
```

With a `ref`, the drawing has to stay on that element. A path that leaves the
window or cannot be read is refused before the mouse is pressed.

## The mouse in the window

In a visible window an arrow shows where the tool's mouse is, and turns orange
while it presses. The browser draws it over the page: the page cannot notice it,
no screenshot contains it, and no action waits for it. It disappears ten seconds
after the last move. `TAU_BROWSER_POINTER=0` turns it off, `TAU_BROWSER_POINTER=1`
shows it in a hidden browser too, for example to record one.

## Flow parameters

Use the existing `fields` input to replace an exact recorded fill/type value
with a named parameter when saving:

```json
{ "action": "flow", "mode": "save", "name": "search", "fields": { "query": "original search text" } }
```

Replay with new values:

```json
{ "action": "flow", "mode": "run", "name": "search", "fields": { "query": "different search text" } }
```

Saved inputs contain `{{query}}` and parameter names. Whole input values match
exactly; whitespace is preserved. The complete flow and all supplied parameters
are validated before browser work begins. Replay resets to the top document and
then follows any recorded frame entries. Existing ordinary version 1 flows remain
readable.

Sensitive fills and typing are excluded from automatic recordings, and their
steps are marked unreplayable. Saving and loading also reject identifiable
credential literals. Review or re-record old flows that are refused. Runtime
parameter values are not written back to flow files or included in replay traces.
A recording cleared inside a frame must return to the top and record its entry
before it can be replayed. Recordings beyond 300 steps require a shorter recording.

## Validation

```text
bun run src/services/browser/frames.test.ts
bun run src/services/browser/pageRows.test.ts
bun run src/services/browser/strokes.test.ts
bun run src/services/browser/shownPointer.test.ts
bun test src/services/browser/flowParameters.test.ts
bun run src/tools/BrowserTool/BrowserTool.test.ts
bun run src/services/browser/browserFrames.live.test.ts
bun run src/tools/BrowserTool/BrowserTool.live.test.ts
bun run src/tools/BrowserTool/BrowserTool.around.live.test.ts
bun run src/tools/BrowserTool/BrowserTool.tasks.live.test.ts
bun run src/tools/BrowserTool/BrowserTool.looks.live.test.ts
bun run src/tools/BrowserTool/BrowserTool.rows.live.test.ts
```

The live checks launch an isolated temporary Chrome/Edge profile and local
fixtures. They test real cross-process frames, native input, uploads, screenshot
pixels, stale refs, the tool as a model calls it and whole tasks on small sites
that are made as awkward as real ones. No extension or additional browser dependency is required.
The Browser tool's schema and prompt remain static across runtime frame and flow
state; discovered page details appear only in tool results.
