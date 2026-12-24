/**
 * SVG path data as the strokes of a held mouse: every M lifts it and goes on
 * elsewhere. Curves become lines so short that nobody can tell them apart.
 */

export interface Spot {
  x: number;
  y: number;
}

/** How many numbers each command takes. */
const TAKES: Record<string, number> = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 };
const LETTER = /[a-z]/iy;
const NUMBER = /[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/iy;
/** Icons are written so tight that the two switches of an arc stick to the next number: "a2 2 0 012 2". */
const SWITCH = /[01]/y;
const FORM = 'It takes SVG path data, like "M10 10 L90 40 M20 60 L50 60".';
/** Enough for a circle as large as any screen. */
const MOST_PIECES = 1_000;

/** @param fine how far a line may be off the curve it stands for, in the units of the path. */
export function strokesOf(path: string, fine: number): Spot[][] | { error: string } {
  const strokes: Spot[][] = [];
  let pen: Spot[] | undefined;
  let x = 0, y = 0, startX = 0, startY = 0, handleX = 0, handleY = 0;
  let at = 0, command = "", before = "";

  const next = (what: RegExp): string | undefined => {
    while (/[\s,]/.test(path[at] ?? "")) at++;
    what.lastIndex = at;
    const found = what.exec(path)?.[0];
    at += found?.length ?? 0;
    return found;
  };
  const line = (toX: number, toY: number) => {
    if (!pen) strokes.push((pen = [{ x, y }]));
    pen.push({ x: (x = toX), y: (y = toY) });
  };
  const curve = (x1: number, y1: number, x2: number, y2: number, x3: number, y3: number) => {
    const x0 = x, y0 = y;
    const bend = Math.max(Math.hypot(x0 - 2 * x1 + x2, y0 - 2 * y1 + y2), Math.hypot(x1 - 2 * x2 + x3, y1 - 2 * y2 + y3));
    const pieces = Math.min(MOST_PIECES, Math.ceil(Math.sqrt((0.75 * bend) / fine)));
    for (let i = 1; i < pieces; i++) {
      const t = i / pieces, u = 1 - t;
      const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
      line(a * x0 + b * x1 + c * x2 + d * x3, a * y0 + b * y1 + c * y2 + d * y3);
    }
    line(x3, y3);
  };
  const arc = (width: number, height: number, turn: number, large: boolean, clockwise: boolean, toX: number, toY: number) => {
    if (toX === x && toY === y) return;
    let rx = Math.abs(width), ry = Math.abs(height);
    if (!rx || !ry) return line(toX, toY);
    // The way from the two ends to the centre, as the SVG standard gives it.
    const cos = Math.cos((turn * Math.PI) / 180), sin = Math.sin((turn * Math.PI) / 180);
    const halfX = (x - toX) / 2, halfY = (y - toY) / 2, middleX = (x + toX) / 2, middleY = (y + toY) / 2;
    const ux = cos * halfX + sin * halfY, uy = cos * halfY - sin * halfX;
    const grow = Math.max(1, Math.hypot(ux / rx, uy / ry));
    rx *= grow;
    ry *= grow;
    const off = (rx * uy) ** 2 + (ry * ux) ** 2;
    const k = Math.sqrt(Math.max(0, ((rx * ry) ** 2 - off) / off)) * (large === clockwise ? -1 : 1);
    const cx = (k * rx * uy) / ry, cy = (-k * ry * ux) / rx;
    const from = Math.atan2((uy - cy) / ry, (ux - cx) / rx);
    let round = Math.atan2((-uy - cy) / ry, (-ux - cx) / rx) - from;
    if (clockwise && round < 0) round += 2 * Math.PI;
    if (!clockwise && round > 0) round -= 2 * Math.PI;
    const pieces = Math.min(MOST_PIECES, Math.ceil(Math.abs(round) / (2 * Math.acos(Math.max(0, 1 - fine / Math.max(rx, ry))))));
    for (let i = 1; i < pieces; i++) {
      const angle = from + (round * i) / pieces, px = cx + rx * Math.cos(angle), py = cy + ry * Math.sin(angle);
      line(cos * px - sin * py + middleX, sin * px + cos * py + middleY);
    }
    line(toX, toY);
  };

  while (/[^\s,]/.test(path.slice(at))) {
    const begin = at;
    const letter = next(LETTER);
    command = letter ?? command;
    const kind = command.toUpperCase();
    const takes = before || kind === "M" ? TAKES[kind] : undefined;
    const n: number[] = [];
    while (n.length < (takes ?? 0)) {
      const part = next(kind === "A" && (n.length === 3 || n.length === 4) ? SWITCH : NUMBER);
      if (part === undefined) break;
      n.push(Number(part));
    }
    // Numbers may repeat the last command, but not one that takes none.
    if (takes === undefined || n.length < takes || !(letter || takes)) {
      return { error: `The path cannot be read from "${path.slice(begin).trim().slice(0, 24)}" on. ${FORM}` };
    }
    const left = command === kind ? 0 : x, up = command === kind ? 0 : y;
    const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0, g = 0] = n;
    switch (kind) {
      case "M":
        pen = undefined;
        startX = x = left + a;
        startY = y = up + b;
        // More pairs behind it are lines.
        command = command === kind ? "L" : "l";
        break;
      case "L":
        line(left + a, up + b);
        break;
      case "H":
        line(left + a, y);
        break;
      case "V":
        line(x, up + a);
        break;
      case "C":
      case "S": {
        const [x1, y1, x2, y2, toX, toY] = kind === "C"
          ? [left + a, up + b, left + c, up + d, left + e, up + f]
          : [/[CS]/.test(before) ? 2 * x - handleX : x, /[CS]/.test(before) ? 2 * y - handleY : y, left + a, up + b, left + c, up + d];
        curve(x1, y1, x2, y2, toX, toY);
        handleX = x2;
        handleY = y2;
        break;
      }
      case "Q":
      case "T": {
        const [qx, qy, toX, toY] = kind === "Q"
          ? [left + a, up + b, left + c, up + d]
          : [/[QT]/.test(before) ? 2 * x - handleX : x, /[QT]/.test(before) ? 2 * y - handleY : y, left + a, up + b];
        curve(x + ((qx - x) * 2) / 3, y + ((qy - y) * 2) / 3, toX + ((qx - toX) * 2) / 3, toY + ((qy - toY) * 2) / 3, toX, toY);
        handleX = qx;
        handleY = qy;
        break;
      }
      case "A":
        arc(a, b, c, d === 1, e === 1, left + f, up + g);
        break;
      case "Z":
        line(startX, startY);
        pen = undefined;
        break;
    }
    before = kind;
  }
  return strokes.length > 0 ? strokes : { error: `The path draws nothing. ${FORM}` };
}

export interface Stop extends Spot {
  /** The line gets its shape here, so the page must not miss it. */
  shapes: boolean;
}

/**
 * The way of the mouse along a stroke. A page only notices where the mouse
 * stops, so long lines get stops in between, at most so far `apart`.
 */
export function stopsOf(stroke: Spot[], apart: number): Stop[] {
  return stroke.slice(1).flatMap((to, i) => {
    const from = stroke[i]!, next = stroke[i + 2];
    const right = to.x - from.x, down = to.y - from.y, length = Math.hypot(right, down);
    const at = (way: number, shapes = false): Stop => ({ x: from.x + (right * way) / length, y: from.y + (down * way) / length, shapes });
    const parts = Math.ceil(length / apart);
    const stops = Array.from({ length: Math.max(0, parts - 1) }, (_, k) => at((length * (k + 1)) / parts));
    const straight = next && right * (next.x - to.x) + down * (next.y - to.y) > 0.87 * length * Math.hypot(next.x - to.x, next.y - to.y);
    if (length > 10 && !straight) {
      // Some pages never draw the newest piece of a line: the last one is short.
      if (!next) stops.push(at(length - 7, true));
      // Others smooth the line and round off every corner at which the mouse does not slow down.
      stops.push(at(length - 2), at(length - 1));
    }
    return [...stops, { ...to, shapes: true }];
  });
}
