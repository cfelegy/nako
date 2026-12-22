/** Live in-memory pointer positions reported by Nako desktop/browser tools during active driving. */

export type PointerSample = {
  x: number;
  y: number;
  width: number;
  height: number;
  at: number;
};

const desktopPointers = new Map<string, PointerSample>();
const machinePointers = new Map<string, PointerSample>();

const desktopKey = (root: string, name: string, instance: string) => `${root}\0${name}\0${instance}`;
const machineKey = (account: string, id: string) => `${account}\0${id}`;

function validSample(x: number, y: number, width: number, height: number): PointerSample | null {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) return null;
  const w = Math.round(width);
  const h = Math.round(height);
  if (w < 2 || h < 2) return null;
  return {
    x: Math.max(0, Math.min(w, x)),
    y: Math.max(0, Math.min(h, y)),
    width: w,
    height: h,
    at: performance.now(),
  };
}

export function reportDesktopPointer(root: string, name: string, instance: string, x: number, y: number, width: number, height: number) {
  const sample = validSample(x, y, width, height);
  if (!sample) return;
  desktopPointers.set(desktopKey(root, name, instance), sample);
}

export function getDesktopPointer(root: string, name: string, instance: string, sinceMs = 0): PointerSample | undefined {
  const sample = desktopPointers.get(desktopKey(root, name, instance));
  if (!sample || sample.at < sinceMs) return undefined;
  return sample;
}

export function clearDesktopPointer(root: string, name: string, instance: string) {
  desktopPointers.delete(desktopKey(root, name, instance));
}

export function reportMachinePointer(account: string, id: string, x: number, y: number, width: number, height: number) {
  const sample = validSample(x, y, width, height);
  if (!sample) return;
  machinePointers.set(machineKey(account, id), sample);
}

export function getMachinePointer(account: string, id: string, sinceMs = 0): PointerSample | undefined {
  const sample = machinePointers.get(machineKey(account, id));
  if (!sample || sample.at < sinceMs) return undefined;
  return sample;
}

export function clearMachinePointer(account: string, id: string) {
  machinePointers.delete(machineKey(account, id));
}
