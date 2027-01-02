import { onTestFinished } from "bun:test";
import { Window } from "happy-dom";
import { act, type ReactElement } from "react";

export async function mount(
  node: ReactElement,
  prepare: () => void = () => {},
) {
  const win = new Window({ url: "http://localhost/" });
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    HTMLInputElement: win.HTMLInputElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      value,
      configurable: true,
      writable: true,
    });
  }
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.body);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    await win.happyDOM.close();
  });
  prepare();
  await act(async () => root.render(node));
  return () => act(() => root.render(null));
}
export function button(name: string) {
  const el = [...document.querySelectorAll("button")].find(
    (el) =>
      (el.ariaLabel ??
        el.getAttribute("aria-label") ??
        el.textContent.trim()) === name,
  );
  if (!el) throw new Error("Missing button " + name);
  return el;
}
export async function click(name: string) {
  await act(async () => button(name).click());
}
export function page() {
  return document.body.textContent;
}
