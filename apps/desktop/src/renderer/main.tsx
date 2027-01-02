import { StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DesktopApp } from "./App";
import {
  parseRendererQueryOptions,
  resolveRendererPreloadApi,
} from "./bootstrap";
import "./styles.css";

export {
  findLiveElectronPreloadApi,
  isDesktopPreloadApi,
  parseRendererQueryOptions,
  resolveRendererPreloadApi,
  type RendererQueryOptions,
} from "./bootstrap";

const mountedRoots = new WeakMap<HTMLElement, Root>();

export async function mountDesktopRenderer(): Promise<Root | undefined> {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return undefined;
  }
  const rootEl = document.getElementById("root");
  if (rootEl === null) return undefined;

  const opts = parseRendererQueryOptions(window.location.search);
  const api = await resolveRendererPreloadApi(window, opts);

  if (api === undefined) {
    rootEl.textContent =
      "CoMinutes desktop preload API is unavailable. Launch inside Electron or pass ?demo=1 for synthetic preview.";
    return undefined;
  }

  let root = mountedRoots.get(rootEl);
  if (root === undefined) {
    root = createRoot(rootEl);
    mountedRoots.set(rootEl, root);
  }
  root.render(
    <StrictMode>
      <DesktopApp
        api={api}
        initialView={opts.view}
        initialTheme={opts.theme}
        initialDrawer={opts.drawer}
        initialPaletteOpen={opts.paletteOpen}
      />
    </StrictMode>,
  );
  return root;
}

void mountDesktopRenderer();
