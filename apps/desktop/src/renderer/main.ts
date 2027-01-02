import type { DesktopPreloadApi } from "../ipc-contract";

type RendererElement = {
  textContent: string | null;
};

type RendererDocument = {
  getElementById(id: string): RendererElement | null;
};

function isRendererDocument(value: unknown): value is RendererDocument {
  return (
    typeof value === "object" &&
    value !== null &&
    "getElementById" in value &&
    typeof value.getElementById === "function"
  );
}

function isPreloadApi(value: unknown): value is DesktopPreloadApi {
  return (
    typeof value === "object" &&
    value !== null &&
    "version" in value &&
    typeof value.version === "string" &&
    "capture" in value &&
    typeof value.capture === "object" &&
    value.capture !== null
  );
}

async function mountShell(): Promise<void> {
  const root: unknown = globalThis;
  if (typeof root !== "object" || root === null) return;
  const docValue = "document" in root ? root.document : undefined;
  const apiValue = "cominutes" in root ? root.cominutes : undefined;
  if (!isRendererDocument(docValue) || !isPreloadApi(apiValue)) return;
  const statusEl = docValue.getElementById("status");
  if (statusEl === null) return;
  const captureState = await apiValue.capture.getState();
  statusEl.textContent = `CoMinutes ${apiValue.version} · Capture ${captureState.status}`;
}

void mountShell();
