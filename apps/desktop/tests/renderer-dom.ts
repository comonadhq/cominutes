import { Window } from "happy-dom";
import { act, type ReactElement } from "react";
import type { Root } from "react-dom/client";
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
  "HTMLAudioElement",
  "HTMLMediaElement",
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
];

const EXTRA_GLOBAL_KEYS = [
  "window",
  "getComputedStyle",
  "matchMedia",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "IS_REACT_ACT_ENVIRONMENT",
];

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

type MountedSlot = {
  readonly container: ReturnType<Window["document"]["createElement"]>;
  readonly render: (element: ReactElement) => Promise<void>;
  readonly unmount: () => Promise<void>;
};

type TestDom = {
  readonly window: Window;
  readonly createSlot: (id: string) => MountedSlot;
  readonly flush: (work: () => void | Promise<void>) => Promise<void>;
  readonly waitFor: (
    predicate: () => boolean,
    label: string,
    timeoutMs?: number,
  ) => Promise<void>;
};

export async function withRendererDom<A>(
  url: string,
  fn: (dom: TestDom) => Promise<A>,
): Promise<A> {
  const win = new Window({ url });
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
  const slots: MountedSlot[] = [];

  const flush = async (work: () => void | Promise<void>): Promise<void> => {
    assignGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    try {
      await act(async () => {
        await work();
      });
    } finally {
      assignGlobal("IS_REACT_ACT_ENVIRONMENT", false);
    }
  };

  const dom: TestDom = {
    window: win,
    createSlot(id: string): MountedSlot {
      const container = win.document.createElement("div");
      container.id = id;
      win.document.body.appendChild(container);
      let root: Root | null = null;
      const slot: MountedSlot = {
        container,
        async render(element: ReactElement): Promise<void> {
          await flush(() => {
            if (root === null) {
              if (!isRootContainer(container)) {
                throw new Error("Invalid mount container");
              }
              root = createRoot(container);
            }
            root.render(element);
          });
        },
        async unmount(): Promise<void> {
          if (root !== null) {
            const toUnmount = root;
            root = null;
            await flush(() => {
              toUnmount.unmount();
            });
          }
        },
      };
      slots.push(slot);
      return slot;
    },
    flush,
    async waitFor(
      predicate: () => boolean,
      label: string,
      timeoutMs = 3_000,
    ): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return;
        await flush(async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 15));
        });
      }
      throw new Error(`Timed out waiting for: ${label}`);
    },
  };

  try {
    return await fn(dom);
  } finally {
    for (const slot of slots) {
      await slot.unmount();
    }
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
