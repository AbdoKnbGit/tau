/**
 * Shows the person at the window where the tool's mouse is and when it presses.
 * The browser itself draws it over the page, so the page neither holds it nor
 * can notice it. Nothing ever waits for it, and nobody needs it to work.
 */

type Tell = (method: string, params: Record<string, unknown>, sessionId: string) => Promise<unknown>;

/** How the browser scales a page: by the zoom the user chose for it, by two fingers, which also shift it, and by the display's own scale. */
interface Scales {
  zoom: number;
  display: number;
  fingers: number;
  left: number;
  top: number;
}

/** The corners of an arrow, right and down from its tip. */
const ARROW = [0, 0, 0, 25, 7, 18, 18, 18];
const RESTING = { r: 26, g: 22, b: 20 };
/** The colour the pick action marks things with. */
const PRESSING = { r: 255, g: 122, b: 61 };
const EDGE = { r: 255, g: 255, b: 255 };
const GLIDE_STEPS = 8;
const GLIDE_STEP_MS = 16;
/** A press is over in no time; its colour stays long enough to be seen. */
const PRESS_SHOWN_MS = 200;
/** After so long without the mouse, the window is the user's alone again. */
const STAYS_MS = 10_000;

export class ShownPointer {
  private readonly prepared = new Set<string>();
  private scales: Scales = { zoom: 1, display: 1, fingers: 1, left: 0, top: 0 };
  private place?: { sessionId: string; x: number; y: number };
  private shown = false;
  /** Counts what was asked for, so that something older stops when something newer comes. */
  private turn = 0;
  private leaving?: ReturnType<typeof setTimeout>;

  constructor(private readonly tell: Tell) {}

  /** Moves there from where it was, as a hand does. */
  async glide(sessionId: string, x: number, y: number): Promise<void> {
    const turn = ++this.turn;
    await this.measure(sessionId);
    const from = this.place?.sessionId === sessionId ? this.place : { x, y };
    for (let i = 1; i <= GLIDE_STEPS && turn === this.turn; i++) {
      const t = i / GLIDE_STEPS;
      const part = t * t * (3 - 2 * t);
      this.draw(sessionId, from.x + (x - from.x) * part, from.y + (y - from.y) * part, false);
      await new Promise((done) => setTimeout(done, GLIDE_STEP_MS));
    }
  }

  /** Is there at once: pressing, or carrying something along. */
  hold(sessionId: string, x: number, y: number): void {
    this.turn++;
    this.draw(sessionId, x, y, true);
  }

  release(): void {
    const turn = ++this.turn;
    setTimeout(() => turn === this.turn && this.back(), PRESS_SHOWN_MS).unref?.();
  }

  /** Takes it away, for a picture of a page or for good. Tells whether there was one. */
  async hide(from?: string): Promise<boolean> {
    this.turn++;
    // A page without it has nothing to wait for, least of all for another page that hangs.
    if (!this.shown || !this.place || (from && from !== this.place.sessionId)) return false;
    clearTimeout(this.leaving);
    this.shown = false;
    await this.tell("Overlay.hideHighlight", {}, this.place.sessionId);
    return true;
  }

  /** Where it was before; another page in the tab has wiped it off. */
  back(): void {
    if (this.place) this.draw(this.place.sessionId, this.place.x, this.place.y, false);
  }

  /** The browser is gone. */
  forget(): void {
    this.turn++;
    clearTimeout(this.leaving);
    this.prepared.clear();
    this.place = undefined;
    this.shown = false;
  }

  /** Each page has its own zoom, and the window may have moved to another display. */
  private async measure(sessionId: string): Promise<void> {
    const seen = (await this.tell("Page.getLayoutMetrics", {}, sessionId)) as
      | { layoutViewport: { clientWidth: number }; cssLayoutViewport: { clientWidth: number }; cssVisualViewport: { zoom?: number; scale?: number; offsetX?: number; offsetY?: number } }
      | undefined;
    const { zoom = 1, scale = 1, offsetX = 0, offsetY = 0 } = seen?.cssVisualViewport ?? {};
    const display = seen && seen.layoutViewport.clientWidth / seen.cssLayoutViewport.clientWidth / zoom;
    if (display) this.scales = { zoom, display, fingers: scale, left: offsetX, top: offsetY };
  }

  private draw(sessionId: string, x: number, y: number, pressing: boolean): void {
    if (!this.prepared.has(sessionId)) {
      this.prepared.add(sessionId);
      void this.tell("DOM.enable", {}, sessionId);
      void this.tell("Overlay.enable", {}, sessionId);
    }
    if (this.shown && this.place && this.place.sessionId !== sessionId) void this.tell("Overlay.hideHighlight", {}, this.place.sessionId);
    this.place = { sessionId, x, y };
    this.shown = true;
    const { zoom, display, fingers, left, top } = this.scales;
    // The browser itself multiplies these by the display's scale once too often (crbug.com/437807128).
    const quad = ARROW.map((n, i) => (n + zoom * fingers * (i % 2 ? y - top : x - left)) / display);
    void this.tell("Overlay.highlightQuad", { quad, color: pressing ? PRESSING : RESTING, outlineColor: EDGE }, sessionId);
    clearTimeout(this.leaving);
    this.leaving = setTimeout(() => void this.hide(), STAYS_MS);
    // It never keeps the program running.
    this.leaving.unref?.();
  }
}
