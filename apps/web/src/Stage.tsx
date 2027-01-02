"use client";

import {
  createContext,
  use,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  mountStage,
  type LoadPainter,
  type Rendering,
  type Scene,
  type StageHandle,
} from "./lifecycle";
import { useTheme } from "./useTheme";

const loadRenderer: LoadPainter = async () => {
  if (typeof window !== "undefined")
    return (await import("./gpu/renderer")).attach;
  throw new Error("The GPU renderer runs only in the browser");
};

export const PainterSource = createContext<LoadPainter>(loadRenderer);

export function Stage({
  scene,
  children,
  onRender,
}: {
  scene: Scene;
  children: ReactNode;
  onRender?: (rendering: Rendering) => void;
}) {
  const load = use(PainterSource);
  const mode = useTheme();
  const host = useRef<HTMLDivElement>(null);
  const handle = useRef<StageHandle>(null);
  const latest = useRef({ scene, mode, onRender });
  const [rendering, setRendering] = useState<Rendering>("static");

  useEffect(() => {
    latest.current = { scene, mode, onRender };
    handle.current?.update({ scene, mode });
  }, [scene, mode, onRender]);

  useEffect(() => {
    if (typeof window === "undefined" || !host.current) return;
    const mounted = mountStage(host.current, load, latest.current, (next) => {
      setRendering(next);
      latest.current.onRender?.(next);
    });
    handle.current = mounted;
    return () => {
      handle.current = null;
      mounted.stop();
    };
  }, [load]);

  return (
    <div
      className={"scene " + scene.kind}
      data-scene={scene.kind}
      data-render={rendering}
      aria-hidden="true"
      ref={host}
    >
      {children}
    </div>
  );
}
