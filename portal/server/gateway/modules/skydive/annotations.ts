import type { SkydiveAnnotation, SkydiveAnnotations, SkydivePoint } from "../api.ts";

const COLORS = new Map<string, string>(Object.entries({
  red: "#ff4040eb",
  green: "#33d973eb",
  blue: "#4094ffeb",
  yellow: "#ffd926eb",
  orange: "#ff8c26eb",
  purple: "#b859ffeb",
  pink: "#ff6bb8eb",
  magenta: "#f24dd9eb",
  white: "#fffffff2",
  black: "#14141ae6",
  gray: "#a6adb8e0",
  grey: "#a6adb8e0",
  primary: "#40bffff2",
  secondary: "#f2a633e6",
}));
const DEFAULT_COLOR = "#26e0f2eb";
const PEN_TOOLS = new Set(["pen", "pen2", "pen3", "pen4", "pen5", "pen6", "pen7"]);
const CLEAR_TYPES = new Set(["annotations.clear", "computer.annotations.clear", "drawing.clear"]);
const TEXT_TYPES = new Set(["text1", "computer.text1", "drawing.text1", "annotations.label", "annotations.text", "annotation.text", "drawing.text"]);
const MAX_ITEMS = 64;
const MAX_POINTS = 256;
const MAX_TEXT = 500;

export function isControlLabel(text: string | undefined) {
  return !!text && /NAKO_(?:AGENT|HANDOFF|TASK|HELP|LOGIN)/i.test(text);
}

export function parseColor(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_COLOR;
  const key = raw.trim().toLowerCase();
  const named = COLORS.get(key);
  if (named) return named;
  if (/^#[0-9a-f]{6}$/.test(key)) return `${key}eb`;
  if (/^#[0-9a-f]{8}$/.test(key)) return key;
  return DEFAULT_COLOR;
}

function parseCoordinate(value: unknown, last?: number): number | undefined {
  let raw = value;
  let relative = false;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if ("relative" in obj) {
      raw = obj.relative;
      relative = true;
    } else if ("absolute" in obj) {
      raw = obj.absolute;
    }
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    relative = trimmed.startsWith("+") || trimmed.startsWith("-");
    raw = trimmed;
  }
  let n: number;
  if (typeof raw === "number") n = raw;
  else if (typeof raw === "string" && raw.length > 0) n = Number(raw);
  else return undefined;
  if (!Number.isFinite(n)) return undefined;
  if (relative) {
    if (last === undefined) return undefined;
    n += last;
  }
  return Math.abs(n) <= 1_000_000 ? n : undefined;
}

function parsePoint(value: unknown, last?: SkydivePoint): SkydivePoint | undefined {
  if (typeof value === "string") {
    const comma = value.indexOf(",");
    if (comma < 0) return undefined;
    const x = parseCoordinate(value.slice(0, comma), last?.x);
    const y = parseCoordinate(value.slice(comma + 1), last?.y);
    return x !== undefined && y !== undefined ? { x, y } : undefined;
  }
  if (Array.isArray(value) && value.length === 2) {
    const x = parseCoordinate(value[0], last?.x);
    const y = parseCoordinate(value[1], last?.y);
    return x !== undefined && y !== undefined ? { x, y } : undefined;
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const x = parseCoordinate(obj.x, last?.x);
    const y = parseCoordinate(obj.y, last?.y);
    return x !== undefined && y !== undefined ? { x, y } : undefined;
  }
  return undefined;
}

function parsePoints(values: unknown, initial?: SkydivePoint): SkydivePoint[] | undefined {
  if (!Array.isArray(values) || !values.length) return undefined;
  const out: SkydivePoint[] = [];
  let last = initial;
  for (const entry of values) {
    const pt = parsePoint(entry, last);
    if (!pt) return undefined;
    out.push(pt);
    last = pt;
  }
  return out;
}

function decimate(points: SkydivePoint[]): SkydivePoint[] {
  if (points.length <= MAX_POINTS) return points;
  const out: SkydivePoint[] = [];
  const last = points.length - 1;
  for (let i = 0; i < MAX_POINTS; i++) {
    out.push(points[Math.round(i * last / (MAX_POINTS - 1))]!);
  }
  return out;
}

function distSqPointSegment(p: SkydivePoint, a: SkydivePoint, b: SkydivePoint) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return (p.x - a.x) ** 2 + (p.y - a.y) ** 2;
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return (p.x - (a.x + t * dx)) ** 2 + (p.y - (a.y + t * dy)) ** 2;
}

function distSqPointPath(p: SkydivePoint, path: SkydivePoint[]) {
  if (path.length === 1) return (p.x - path[0]!.x) ** 2 + (p.y - path[0]!.y) ** 2;
  let best = Infinity;
  for (let i = 1; i < path.length; i++) {
    best = Math.min(best, distSqPointSegment(p, path[i - 1]!, path[i]!));
  }
  return best;
}

function cross(a: SkydivePoint, b: SkydivePoint, c: SkydivePoint) {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function segmentsClose(a: SkydivePoint, b: SkydivePoint, c: SkydivePoint, d: SkydivePoint, hitSq: number) {
  const c1 = cross(a, b, c), c2 = cross(a, b, d);
  const c3 = cross(c, d, a), c4 = cross(c, d, b);
  if (((c1 > 0 && c2 < 0) || (c1 < 0 && c2 > 0)) && ((c3 > 0 && c4 < 0) || (c3 < 0 && c4 > 0))) return true;
  return distSqPointSegment(a, c, d) <= hitSq || distSqPointSegment(b, c, d) <= hitSq
    || distSqPointSegment(c, a, b) <= hitSq || distSqPointSegment(d, a, b) <= hitSq;
}

function segmentHitsPath(a: SkydivePoint, b: SkydivePoint, path: SkydivePoint[], hitSq: number) {
  if (path.length === 1) return distSqPointSegment(path[0]!, a, b) <= hitSq;
  for (let i = 1; i < path.length; i++) {
    if (segmentsClose(a, b, path[i - 1]!, path[i]!, hitSq)) return true;
  }
  return false;
}

function segmentIntersectsRect(a: SkydivePoint, b: SkydivePoint, left: number, top: number, right: number, bottom: number) {
  let t0 = 0;
  let t1 = 1;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const checks: [number, number][] = [
    [-dx, a.x - left],
    [dx, right - a.x],
    [-dy, a.y - top],
    [dy, bottom - a.y],
  ];
  for (const [p, q] of checks) {
    if (p === 0) {
      if (q < 0) return false;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
    }
  }
  return true;
}

function pathHitsRect(path: SkydivePoint[], left: number, top: number, right: number, bottom: number) {
  if (path.length === 1) {
    const p = path[0]!;
    return p.x >= left && p.x <= right && p.y >= top && p.y <= bottom;
  }
  for (let i = 1; i < path.length; i++) {
    if (segmentIntersectsRect(path[i - 1]!, path[i]!, left, top, right, bottom)) return true;
  }
  return false;
}

export function isDrawingCommand(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const type = (raw as Record<string, unknown>).type;
  if (typeof type !== "string") return false;
  if (CLEAR_TYPES.has(type) || TEXT_TYPES.has(type) || type === "computer.ink") return true;
  const short = type.split(".").at(-1) ?? "";
  return PEN_TOOLS.has(short) || short === "eraser";
}

export function commandText(raw: unknown): string | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  for (const key of ["text", "label", "title"]) {
    if (typeof obj[key] === "string") return obj[key];
  }
  return undefined;
}

export type ApplyResult = { changed: boolean; cleared?: boolean; suppressed?: boolean; invalid?: boolean };

export class DiveAnnotations {
  private readonly items: SkydiveAnnotation[] = [];
  private readonly positions = new Map<string, SkydivePoint>();

  constructor(public width: number, public height: number) {}

  setSize(width: number, height: number) {
    if (Number.isInteger(width) && width >= 2 && Number.isInteger(height) && height >= 2) {
      this.width = width;
      this.height = height;
    }
  }

  clear(): boolean {
    const had = this.items.length > 0;
    this.items.length = 0;
    this.positions.clear();
    return had;
  }

  snapshot(): SkydiveAnnotations | undefined {
    if (!this.items.length) return undefined;
    return { width: this.width, height: this.height, items: this.items.slice() };
  }

  apply(raw: unknown): ApplyResult {
    if (!raw || typeof raw !== "object") return { changed: false };
    const cmd = raw as Record<string, unknown>;
    const type = typeof cmd.type === "string" ? cmd.type : "";
    if (!type) return { changed: false };

    if (CLEAR_TYPES.has(type)) {
      return { changed: this.clear(), cleared: true };
    }

    const short = type.split(".").at(-1) ?? "";
    let tool = "";
    if (type === "computer.ink") {
      tool = typeof cmd.tool === "string" ? cmd.tool : "pen";
    } else if (PEN_TOOLS.has(short) || short === "eraser") {
      tool = short;
    } else if (TEXT_TYPES.has(type)) {
      tool = "text1";
    } else {
      return { changed: false };
    }

    if (tool === "text1") return this.applyLabel(cmd, type);
    if (tool === "eraser") return this.applyEraser(cmd);
    if (PEN_TOOLS.has(tool)) return this.applyStroke(cmd, tool);
    return { changed: false };
  }

  private applyLabel(cmd: Record<string, unknown>, type: string): ApplyResult {
    const rawText = commandText(cmd);
    if (rawText === undefined) return { changed: false };
    if (isControlLabel(rawText)) return { changed: false, suppressed: true };
    const text = rawText.replace(/^@label /, "").trim();
    if (!text || text.includes("\0")) return { changed: false };

    let anchor: SkydivePoint | undefined;
    const path = parsePoints(cmd.points, this.positions.get("text1"));
    if (path?.length) {
      anchor = path[0];
      this.positions.set("text1", path.at(-1)!);
    } else if (cmd.at !== undefined) {
      anchor = parsePoint(cmd.at);
    } else if (cmd.origin !== undefined) {
      anchor = parsePoint(cmd.origin);
    } else if (cmd.x !== undefined && cmd.y !== undefined) {
      anchor = parsePoint({ x: cmd.x, y: cmd.y });
    }
    if (!anchor) return { changed: false };

    const rawSize = typeof cmd.size === "number" && Number.isFinite(cmd.size) && cmd.size > 0
      ? cmd.size
      : (type === "annotations.label" ? 22 : 26);
    const size = Math.max(8, Math.min(Math.min(this.width, this.height) / 2, rawSize));
    const color = parseColor(cmd.color ?? "primary");
    this.push({
      kind: "label",
      color,
      size,
      x: Math.max(0, Math.min(this.width, anchor.x)),
      y: Math.max(0, Math.min(this.height, anchor.y)),
      text: text.slice(0, MAX_TEXT),
    });
    return { changed: true };
  }

  private applyStroke(cmd: Record<string, unknown>, tool: string): ApplyResult {
    const path = parsePoints(cmd.points, this.positions.get(tool));
    if (!path?.length) return { changed: false, invalid: true };
    this.positions.set(tool, path.at(-1)!);
    const rawSize = typeof cmd.size === "number" && Number.isFinite(cmd.size) && cmd.size > 0 ? cmd.size : 5;
    const width = Math.max(1, Math.min(Math.max(this.width, this.height), rawSize));
    const color = parseColor(cmd.color ?? "primary");
    this.push({ kind: "stroke", color, width, points: decimate(path) });
    return { changed: true };
  }

  private applyEraser(cmd: Record<string, unknown>): ApplyResult {
    const path = parsePoints(cmd.points, this.positions.get("eraser"));
    if (!path?.length) return { changed: false, invalid: true };
    this.positions.set("eraser", path.at(-1)!);
    const rawSize = typeof cmd.size === "number" && Number.isFinite(cmd.size) && cmd.size > 0 ? cmd.size : 5;
    const radius = Math.max(1, Math.min(2 * Math.max(this.width, this.height), rawSize)) / 2;

    let changed = false;
    let cleared = false;
    const next: SkydiveAnnotation[] = [];
    for (const item of this.items) {
      if (item.kind === "label") {
        const padX = Math.max(12, Math.round(item.size * 0.76));
        const padY = Math.max(8, Math.round(item.size * 0.43));
        const maxW = Math.min(this.width, Math.max(120, this.width * 0.42));
        const estW = Math.min(maxW, Math.max(40, item.text.length * item.size * 0.58 + padX * 2));
        const lines = Math.max(1, Math.ceil((item.text.length * item.size * 0.58) / Math.max(40, estW - padX * 2)));
        const estH = lines * item.size * 1.36 + padY * 2;
        const left = Math.max(0, Math.min(this.width - estW, item.x - padX));
        const top = Math.max(0, Math.min(this.height - estH, item.y));
        if (pathHitsRect(path, left - radius, top - radius, left + estW + radius, top + estH + radius)) {
          changed = true;
          cleared = true;
          continue;
        }
        next.push(item);
      } else {
        const hitSq = (radius + item.width / 2) ** 2;
        if (item.points.length === 1) {
          if (distSqPointPath(item.points[0]!, path) <= hitSq) changed = true;
          else next.push(item);
          continue;
        }
        const segments: SkydivePoint[][] = [];
        let run: SkydivePoint[] = [];
        let touched = false;
        for (let i = 1; i < item.points.length; i++) {
          const a = item.points[i - 1]!, b = item.points[i]!;
          if (segmentHitsPath(a, b, path, hitSq)) {
            touched = true;
            if (run.length >= 2) segments.push(run);
            run = [];
          } else {
            if (!run.length) run.push(a);
            run.push(b);
          }
        }
        if (run.length >= 2) segments.push(run);
        if (!touched) {
          next.push(item);
        } else {
          changed = true;
          for (const seg of segments) next.push({ ...item, points: seg });
        }
      }
    }
    if (changed) {
      this.items.length = 0;
      this.items.push(...next.slice(-MAX_ITEMS));
    }
    return { changed, cleared: cleared || undefined };
  }

  private push(item: SkydiveAnnotation) {
    if (this.items.length >= MAX_ITEMS) this.items.shift();
    this.items.push(item);
  }
}

export type TraceHandlers = {
  annotations: DiveAnnotations;
  onLabel?(text: string): void;
  onCommands?(updates: { op: string; command_id: string; command?: Record<string, unknown> }[]): void;
  onResults?(count: number): void;
  onPointer?(x: number, y: number): void;
};

export function pointerOfCommand(cmd: Record<string, unknown>): SkydivePoint | undefined {
  const type = typeof cmd.type === "string" ? cmd.type : "";
  if (type === "computer.move" || type === "computer.click") {
    return parsePoint({ x: cmd.x, y: cmd.y });
  }
  if (type === "computer.drag") {
    return parsePoint(cmd.to) ?? parsePoint(cmd.from);
  }
  if (type === "computer.scroll") {
    const hasDelta = cmd.dx !== undefined || cmd.dy !== undefined || cmd.delta_x !== undefined || cmd.delta_y !== undefined;
    if (hasDelta && cmd.x !== undefined && cmd.y !== undefined) {
      return parsePoint({ x: cmd.x, y: cmd.y });
    }
  }
  return undefined;
}

/** Parses untruncated JSONL entries from Freefall's --trace file. */
export class FreefallTrace {
  private readonly pending = new Map<string, unknown>();
  private readonly pendingPointers = new Map<string, SkydivePoint>();

  constructor(private readonly handlers: TraceHandlers) {}

  readLine(line: string) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let entry: { dir?: unknown; event?: unknown };
    try {
      entry = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!entry.event || typeof entry.event !== "object") return;
    const data = entry.event as Record<string, unknown>;
    if (entry.dir === "in") this.readIncoming(data);
    else if (entry.dir === "out") this.readOutgoing(data);
  }

  private readIncoming(data: Record<string, unknown>) {
    if (data.type === "annotations.clear" || data.type === "computer.annotations.clear") {
      this.handlers.annotations.clear();
      return;
    }
    if (data.type === "computer.label.updated") {
      const text = commandText(data);
      if (text) this.handlers.onLabel?.(text);
      return;
    }
    if (data.type === "computer.commands" && Array.isArray(data.updates)) {
      this.readUpdates(data.updates);
    }
  }

  private readUpdates(rawUpdates: unknown[]) {
    const updates: { op: string; command_id: string; command?: Record<string, unknown> }[] = [];
    for (const item of rawUpdates) {
      if (!item || typeof item !== "object") continue;
      const u = item as Record<string, unknown>;
      if (typeof u.op !== "string" || typeof u.command_id !== "string") continue;
      const cmd = u.command && typeof u.command === "object" ? u.command as Record<string, unknown> : undefined;
      updates.push({ op: u.op, command_id: u.command_id, command: cmd });
      if (u.op === "ready" && cmd) {
        if (isDrawingCommand(cmd)) this.stash(u.command_id, cmd);
        const pt = pointerOfCommand(cmd);
        if (pt) this.stashPointer(u.command_id, pt);
      }
    }
    if (updates.length) this.handlers.onCommands?.(updates);
  }

  private stash(id: string, cmd: Record<string, unknown>) {
    if (this.pending.size >= 512) {
      const oldest = this.pending.keys().next().value;
      if (oldest !== undefined) this.pending.delete(oldest);
    }
    this.pending.set(id, cmd);
  }

  private stashPointer(id: string, pt: SkydivePoint) {
    if (this.pendingPointers.size >= 512) {
      const oldest = this.pendingPointers.keys().next().value;
      if (oldest !== undefined) this.pendingPointers.delete(oldest);
    }
    this.pendingPointers.set(id, pt);
  }

  private readOutgoing(data: Record<string, unknown>) {
    if (data.type !== "computer.command.results" || !Array.isArray(data.results)) return;
    this.handlers.onResults?.(data.results.length);
    for (const item of data.results) {
      if (!item || typeof item !== "object") continue;
      const r = item as Record<string, unknown>;
      if (typeof r.command_id !== "string") continue;
      const cmd = this.pending.get(r.command_id);
      this.pending.delete(r.command_id);
      const pt = this.pendingPointers.get(r.command_id);
      this.pendingPointers.delete(r.command_id);
      if (r.status === "succeeded") {
        if (cmd) this.handlers.annotations.apply(cmd);
        if (pt) this.handlers.onPointer?.(pt.x, pt.y);
      }
    }
  }
}
