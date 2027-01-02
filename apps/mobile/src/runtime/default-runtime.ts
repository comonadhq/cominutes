import { createMemoryCredentialStore } from "../pairing";
import { createMobileCaptureSupervisor } from "../recording/supervisor";
import type {
  BackgroundEncoder,
  MobileCaptureStorageAdapter,
} from "../recording/types";
import type { Meeting } from "../screens/view-models";
import { createLocalStorage, createLocalVault } from "./local-storage";
import { createPreviewEncoder } from "./preview-encoder";

export const previewPairingCode = "123456";

export function createDefaultMobileRuntime({
  storage = createLocalStorage(),
  encoder = createPreviewEncoder(),
}: {
  storage?: MobileCaptureStorageAdapter;
  encoder?: BackgroundEncoder;
} = {}) {
  let nextId = 0;
  let meetings: readonly Meeting[] = [];
  const listeners = new Set<() => void>();
  const vault = createLocalVault(
    ({ sessionId, durationMs, visibility, inferencePolicy }) => {
      meetings = [
        {
          id: sessionId,
          title: "Meeting " + (meetings.length + 1),
          durationMs,
          visibility,
          inferencePolicy,
        },
        ...meetings,
      ];
      for (const notify of listeners) notify();
    },
  );
  const supervisor = createMobileCaptureSupervisor({
    storage,
    vault,
    encoder,
  });
  return {
    supervisor,
    dispose() {
      if (supervisor.state().kind === "Starting") {
        const unsubscribe = supervisor.subscribe(() => {
          unsubscribe();
          if (supervisor.state().kind === "Recording")
            void supervisor.stopAndSeal();
        });
      } else if (supervisor.state().kind === "Recording") {
        void supervisor.stopAndSeal();
      }
    },
    nextSessionId: () => "preview-" + ++nextId,
    levels(sequence: number) {
      return Array.from(
        { length: 32 },
        (_, i) => 0.15 + 0.7 * Math.abs(Math.sin((i + sequence) * 0.75)),
      );
    },
    meetings: () => meetings,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    pairing: {
      credentials: createMemoryCredentialStore(),
      async resolveCode(code: string) {
        if (code !== previewPairingCode) return undefined;
        return {
          hubUrl: "https://preview.example.test",
          hubPublicKeyHex: "ab".repeat(32),
          pairingCode: code,
          expiresAtMs: Date.now() + 60000,
        };
      },
      async exchange() {
        return "local-preview";
      },
    },
  };
}

export async function scanHubQr(camera: unknown): Promise<unknown> {
  if (
    typeof camera !== "object" ||
    camera === null ||
    !("scanQRCode" in camera) ||
    typeof camera.scanQRCode !== "function"
  )
    throw Error("camera unavailable");
  return camera.scanQRCode();
}
