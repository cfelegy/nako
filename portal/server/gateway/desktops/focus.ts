// Ask the foreground page only whether it accepts typing. No field values, labels
// or page content cross the viewer protocol. Allow the Wayland click to land first.
const expression = `new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
  let field = document.activeElement;
  if (!document.hasFocus()) return resolve(false);
  while (field) {
    const inner = field.shadowRoot?.activeElement ?? (field.localName === 'iframe' && field.contentDocument?.activeElement);
    if (!inner) break;
    field = inner;
  }
  resolve(!!field && field.inputMode !== 'none' && !field.matches(':disabled') && !field.readOnly && (
    field.isContentEditable || field.localName === 'textarea' ||
    (field.localName === 'input' && ['text','search','email','tel','url','password','number'].includes(field.type))
  ));
})))`;

// This hint is optional: a blocked tab or a closed browser must not end remote control.
export async function editableFocus(port: number): Promise<boolean | undefined> {
  const signal = AbortSignal.timeout(350);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal, redirect: "error" });
    if (!response.ok) return;
    const targets = await response.json() as { type: string; id: string }[];
    const page = targets.find(t => t.type === "page");
    if (!page || signal.aborted) return;
    const socket = new WebSocket(`ws://127.0.0.1:${port}/devtools/page/${encodeURIComponent(page.id)}`);
    return await new Promise<boolean | undefined>((resolve) => {
      const done = () => resolve(undefined);
      signal.addEventListener("abort", done, { once: true });
      socket.addEventListener("close", done);
      socket.addEventListener("error", done);
      socket.addEventListener("open", () => socket.send(JSON.stringify({
        id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true },
      })));
      socket.addEventListener("message", ({ data }) => {
        const message = JSON.parse(String(data));
        if (message.id !== 1) return;
        const value = message.result?.result?.value;
        resolve(typeof value === "boolean" ? value : undefined);
      });
    }).finally(() => socket.close());
  } catch {
    return undefined;
  }
}
