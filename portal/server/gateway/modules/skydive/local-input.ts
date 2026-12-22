import { z } from "zod";
import type { DesktopInput, MachineLease } from "../api.ts";

export type Input = z.infer<typeof DesktopInput>;
type Display = MachineLease["display"];
/** What earlier commands left down, and where they left the pointer. */
export type Held = { keys: Map<number, string>; button?: "left" | "right"; x: number; y: number };
export type Step = { clear?: boolean; reply?: string; draw?: unknown; events: Input[]; delay?: number };

const pixel = z.number().min(-4096).max(4096);
const coordinate = z.union([pixel, z.strictObject({ absolute: pixel }), z.strictObject({ relative: pixel })]);
const point = { x: coordinate, y: coordinate };
const target = { x: coordinate.optional(), y: coordinate.optional() };
const mouse = z.enum(["left", "right"]);
const button = mouse.default("left");
const count = z.int().min(1).max(3).optional();
const delta = z.number().min(-4096).max(4096).optional();
const keyName = z.string().min(1).max(32);
// An unused key or character arrives empty.
const maybeKey = z.string().max(32).optional();
const waitTime = z.number().nonnegative().optional();
const inkColor = z.string().max(64).optional();
const inkPoints = z.array(z.unknown()).max(4096).optional();
const inkFields = { points: inkPoints, color: inkColor, size: z.number().finite().optional(), x: z.unknown().optional(), y: z.unknown().optional(), at: z.unknown().optional(), origin: z.unknown().optional() };
const overlay = z.discriminatedUnion("type", [
  z.object({ type: z.literal(["annotations.clear", "computer.annotations.clear", "drawing.clear"]) }),
  z.object({ type: z.literal("computer.confirm.cancel") }),
  z.object({ type: z.literal(["text1", "computer.text1", "drawing.text1"]), text: z.string().max(8192), ...inkFields }),
  z.object({ type: z.literal(["pen", "pen2", "pen3", "pen4", "pen5", "pen6", "pen7", "eraser"]), ...inkFields }),
  z.object({ type: z.literal("computer.ink"), tool: z.enum(["text1", "pen", "pen2", "pen3", "pen4", "pen5", "pen6", "pen7", "eraser"]), text: z.string().max(8192).optional(), ...inkFields }),
]);
const command = z.discriminatedUnion("type", [
  ...overlay.options,
  z.strictObject({ type: z.literal("computer.move"), ...point }),
  z.strictObject({ type: z.literal("computer.click"), ...target, button, count, clicks: count }),
  z.strictObject({ type: z.literal("computer.drag"), from: z.strictObject(point).optional(), to: z.strictObject(point).optional(), ...target, button }),
  z.strictObject({ type: z.literal("computer.scroll"), ...target, dx: delta, dy: delta, delta_x: delta, delta_y: delta }),
  z.strictObject({ type: z.literal("computer.text"), text: z.string().min(1).max(8192).refine(text => !text.includes("\0")) }),
  z.strictObject({ type: z.literal("computer.press"), key: maybeKey, character: maybeKey }),
  z.strictObject({ type: z.literal("computer.hotkey"), keys: keyName.array().min(1).max(5).optional(), name: z.literal("spotlight").optional() }),
  z.strictObject({ type: z.literal("computer.hold"), key: maybeKey, character: maybeKey, button: mouse.optional(), ...target }),
  z.strictObject({ type: z.literal("computer.release"), key: maybeKey, character: maybeKey, button: mouse.optional() }),
  z.strictObject({ type: z.literal(["computer.wait", "computer.sleep"]), ms: waitTime, seconds: waitTime, duration: waitTime }),
]);

function invalid(): never { throw new Error("Unsupported desktop action"); }

const keys = new Map(Object.entries({
  escape: 1, esc: 1, backspace: 14, tab: 15, enter: 28, return: 28, space: 57, " ": 57,
  home: 102, up: 103, pageup: 104, left: 105, right: 106, end: 107, down: 108, pagedown: 109, delete: 111,
}));
const modifier = (key: string, platform: Display["platform"]) => {
  switch (key.toLowerCase()) {
    case "ctrl": case "control": return platform === "macos" ? 97 : 29;
    case "command": case "cmd": case "meta": case "win": return platform === "macos" ? 29 : 125;
    case "shift": return 42;
    case "option": case "alt": return 56;
    default: return invalid();
  }
};

// Printable US keys in evdev order, starting at code 2. Spaces skip named keys.
const plain = "1234567890-=  qwertyuiop[]  asdfghjkl;'` \\zxcvbnm,./";
const shifted = "!@#$%^&*()_+  QWERTYUIOP{}  ASDFGHJKL:\"~ |ZXCVBNM<>?";
const edge = (code: number, down: boolean): Input => ({ kind: "key", code, down });

function chord(names: string[], platform: Display["platform"], held: Map<number, string>): Step {
  const mods: number[] = names.slice(0, -1).map(name => modifier(name, platform));
  const key = names.at(-1)!;
  const shift = key.length === 1 && key !== " " && shifted.includes(key);
  if (shift && !mods.includes(42)) mods.push(42);
  const offset = key.length === 1 ? (shift ? shifted : plain).indexOf(key) : -1;
  const code = keys.get(key.toLowerCase()) ?? (offset >= 0 ? offset + 2 : modifier(key, platform));
  if (held.has(code) || mods.includes(code) || new Set(mods).size !== mods.length) invalid();
  const codes = [...mods.filter(m => !held.has(m)), code];
  return { events: [...codes.map(c => edge(c, true)), ...codes.toReversed().map(c => edge(c, false))] };
}

type Coordinate = z.infer<typeof coordinate>;
const scale = (n: number, size: number) => Math.round(n * 65535 / (size - 1));

/** Moves the pointer. A missing axis stays where it is. */
function pointer(display: Display, { x, y }: { x?: Coordinate; y?: Coordinate }, held: Held): Input[] {
  if (x === undefined && y === undefined) return [];
  const resolve = (value: Coordinate | undefined, from: number, size: number) => {
    const n = value === undefined ? from : typeof value === "number" ? value : "absolute" in value ? value.absolute : from + value.relative;
    const at = Math.round(n);
    if (at < 0 || at >= size) invalid();
    return at;
  };
  held.x = resolve(x, held.x, display.width);
  held.y = resolve(y, held.y, display.height);
  return [{ kind: "motion", x: scale(held.x, display.width), y: scale(held.y, display.height) }];
}

function press(side: "left" | "right", down: boolean, held: Held): Input[] {
  if (down === (held.button !== undefined) || (held.button ?? side) !== side) invalid();
  held.button = down ? side : undefined;
  return [{ kind: "button", right: side === "right", down }];
}

function scroll(display: Display, action: Extract<z.infer<typeof command>, { type: "computer.scroll" }>, held: Held): Step {
  const { dx, dy, delta_x, delta_y, x, y } = action;
  if ((dx !== undefined && delta_x !== undefined) || (dy !== undefined && delta_y !== undefined)) invalid();
  const legacy = x === undefined && dx === undefined && dy === undefined && delta_x === undefined && delta_y === undefined;
  // Freefall uses a lone y for the legacy vertical delta, negative for down.
  const horizontal = dx ?? delta_x ?? 0;
  const vertical = dy ?? delta_y ?? (legacy && typeof y === "number" ? y : 0);
  if (!horizontal && !vertical) invalid();
  const events = legacy ? [] : pointer(display, action, held);
  events.push({ kind: "scroll", dx: -horizontal || 0, dy: -vertical || 0 });
  return { events };
}

function click(display: Display, action: Extract<z.infer<typeof command>, { type: "computer.click" }>, held: Held): Step {
  if (action.count && action.clicks) invalid();
  const events = pointer(display, action, held);
  for (let i = 0; i < (action.count ?? action.clicks ?? 1); i++) {
    for (const down of [true, false]) events.push(...press(action.button, down, held));
  }
  return { events };
}

function drag(display: Display, action: Extract<z.infer<typeof command>, { type: "computer.drag" }>, held: Held): Step {
  const to = action.to ?? { x: action.x, y: action.y };
  const events = [...pointer(display, action.from ?? {}, held), ...press(action.button, true, held)];
  // Without a target the button stays down for the moves and release that follow.
  if (to.x === undefined && to.y === undefined) return { events };
  return { events: [...events, ...pointer(display, to, held), ...press(action.button, false, held)] };
}

/** Translate commands into input events, waits, drawings or replies, never shell actions. */
export function desktopStep(display: Display, raw: unknown, held: Held): Step {
  const action = command.parse(raw);
  const { platform } = display;
  switch (action.type) {
    case "computer.move": return { events: pointer(display, action, held) };
    case "computer.click": return click(display, action, held);
    case "computer.drag": return drag(display, action, held);
    case "computer.scroll": return scroll(display, action, held);
    case "computer.text": return { events: [{ kind: "text", value: action.text }] };
    case "computer.hold": case "computer.release": return hold(display, action, held);
    case "computer.press":
      if (!!action.key === !!action.character) invalid();
      return chord([action.key || action.character!], platform, held.keys);
    case "computer.hotkey":
      if (!!action.keys === !!action.name) invalid();
      return chord(action.keys ?? (platform === "macos" ? ["cmd", "space"] : ["win"]), platform, held.keys);
    case "computer.wait": case "computer.sleep": return waitStep(action);
    default: return overlayStep(action);
  }
}

function overlayStep(action: z.infer<typeof overlay>): Step {
  switch (action.type) {
    // Drawings can appear in the overlay. Text replies go to the driver, not the viewer or keyboard.
    case "annotations.clear": case "computer.annotations.clear": case "drawing.clear": return { events: [], clear: true };
    case "computer.confirm.cancel": return { events: [] };
    case "text1": case "computer.text1": case "drawing.text1": return { events: [], reply: action.text, draw: action };
    case "pen": case "pen2": case "pen3": case "pen4": case "pen5": case "pen6": case "pen7": case "eraser":
      return { events: [], draw: action };
    case "computer.ink":
      return { events: [], reply: action.tool === "text1" ? action.text : undefined, draw: action };
  }
}

function waitStep({ ms, seconds: secs, duration, type }: Extract<z.infer<typeof command>, { ms?: number }>): Step {
  if ([ms, secs, duration].filter(v => v !== undefined).length > 1) invalid();
  const delay = ms ?? 1000 * (secs ?? duration ?? (type === "computer.sleep" ? 0.1 : 0.25));
  // Match Freefall’s wait cap without relaxing input freshness.
  return { events: [], delay: Math.min(2000, delay) };
}

function hold(display: Display, action: Extract<z.infer<typeof command>, { type: "computer.hold" | "computer.release" }>, held: Held): Step {
  const down = action.type === "computer.hold";
  const key = action.key || action.character;
  if (action.button) {
    if (key) invalid();
    return { events: [...(action.type === "computer.hold" ? pointer(display, action, held) : []), ...press(action.button, down, held)] };
  }
  if (!key) {
    if (down) invalid();
    held.keys.clear();
    held.button = undefined;
    return { events: [{ kind: "release" }] };
  }
  const code = modifier(key, display.platform);
  if (down) held.keys.set(code, key);
  else held.keys.delete(code);
  return { events: [{ kind: "key", code, down }] };
}
