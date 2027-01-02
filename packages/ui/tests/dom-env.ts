import {
  Window,
  type Document as HappyDocument,
  type HTMLElement as HappyHtmlElement,
} from "happy-dom";
import { act, type ReactElement } from "react";
import type { Root } from "react-dom/client";

export type DomHarness = {
  readonly window: Window;
  readonly document: HappyDocument;
  readonly container: HappyHtmlElement;
  readonly render: (element: ReactElement) => Promise<void>;
  readonly flush: (fn: () => void | Promise<void>) => Promise<void>;
  readonly unmount: () => Promise<void>;
};

const WINDOW_GLOBAL_KEYS = [
  "document",
  "navigator",
  "location",
  "history",
  "HTMLElement",
  "HTMLDivElement",
  "HTMLSpanElement",
  "HTMLButtonElement",
  "HTMLInputElement",
  "HTMLTextAreaElement",
  "HTMLFieldSetElement",
  "HTMLFormElement",
  "HTMLLabelElement",
  "HTMLSelectElement",
  "HTMLOptionElement",
  "HTMLAnchorElement",
  "HTMLDialogElement",
  "HTMLSlotElement",
  "SVGElement",
  "SVGSVGElement",
  "Element",
  "Node",
  "NodeFilter",
  "Text",
  "Comment",
  "DocumentFragment",
  "ShadowRoot",
  "Event",
  "UIEvent",
  "CustomEvent",
  "KeyboardEvent",
  "MouseEvent",
  "PointerEvent",
  "FocusEvent",
  "InputEvent",
  "MutationObserver",
  "ResizeObserver",
  "IntersectionObserver",
  "DOMRect",
  "CSS",
] as const;

const EXTRA_GLOBAL_KEYS = [
  "window",
  "getComputedStyle",
  "matchMedia",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

function isRootContainer(
  value: unknown,
): value is Parameters<typeof import("react-dom/client").createRoot>[0] {
  return (
    typeof value === "object" &&
    value !== null &&
    "nodeType" in value &&
    (value.nodeType === 1 || value.nodeType === 11)
  );
}

export async function withDomEnv<A>(
  fn: (harness: DomHarness) => Promise<A>,
): Promise<A> {
  const win = new Window({ url: "http://localhost:3000/" });
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const globalRecord: Record<string, unknown> = globalThis;

  for (const key of [...WINDOW_GLOBAL_KEYS, ...EXTRA_GLOBAL_KEYS]) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  const assignGlobal = (key: string, value: unknown): void => {
    if (value === undefined) return;
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  };

  assignGlobal("window", win);
  for (const key of WINDOW_GLOBAL_KEYS) {
    assignGlobal(key, Reflect.get(win, key));
  }
  assignGlobal("getComputedStyle", win.getComputedStyle.bind(win));
  assignGlobal("matchMedia", win.matchMedia.bind(win));
  assignGlobal("requestAnimationFrame", (cb: (time: number) => void) =>
    setTimeout(() => cb(Date.now()), 0),
  );
  assignGlobal("cancelAnimationFrame", (id: ReturnType<typeof setTimeout>) =>
    clearTimeout(id),
  );
  assignGlobal("IS_REACT_ACT_ENVIRONMENT", false);

  const { createRoot } = await import("react-dom/client");
  const container = win.document.createElement("div");
  container.id = "cominutes-test-root";
  win.document.body.appendChild(container);
  let root: Root | null = null;

  const harness: DomHarness = {
    window: win,
    document: win.document,
    container,
    async render(element: ReactElement): Promise<void> {
      assignGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      try {
        await act(async () => {
          if (root === null) {
            if (!isRootContainer(container)) {
              throw new Error(
                "Test mount container is not a valid DOM container",
              );
            }
            root = createRoot(container);
          }
          root.render(element);
        });
      } finally {
        assignGlobal("IS_REACT_ACT_ENVIRONMENT", false);
      }
    },
    async flush(fn: () => void | Promise<void>): Promise<void> {
      assignGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      try {
        await act(async () => {
          await fn();
        });
      } finally {
        assignGlobal("IS_REACT_ACT_ENVIRONMENT", false);
      }
    },
    async unmount(): Promise<void> {
      if (root !== null) {
        const toUnmount = root;
        root = null;
        assignGlobal("IS_REACT_ACT_ENVIRONMENT", true);
        try {
          await act(async () => {
            toUnmount.unmount();
          });
        } finally {
          assignGlobal("IS_REACT_ACT_ENVIRONMENT", false);
        }
      }
    },
  };

  try {
    return await fn(harness);
  } finally {
    await harness.unmount();
    await win.happyDOM.close();
    for (const key of [...WINDOW_GLOBAL_KEYS, ...EXTRA_GLOBAL_KEYS]) {
      const desc = saved.get(key);
      if (desc === undefined) {
        delete globalRecord[key];
      } else {
        Object.defineProperty(globalThis, key, desc);
      }
    }
  }
}
