import { writeSync } from "node:fs";
import { createInProcessPreloadApi } from "../../src/in-process-api";
import { createSyntheticTestCaptureRunner } from "../../src/capture";
import { createDesktopServices } from "../../src/runtime-services";

const [, , userDataDir, base64, mode] = process.argv;
if (!userDataDir || !base64)
  throw new Error("Missing synthetic vault or image");
const services = await createDesktopServices({
  userDataDir,
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: () => Buffer.alloc(0),
    decryptString: () => "",
  },
  captureRunner: createSyntheticTestCaptureRunner(),
  screenSnapshotProvider: async () => ({
    png: Buffer.from(base64, "base64"),
    width: 1,
    height: 1,
    sourceLabel: "Display",
  }),
});
const { api } = createInProcessPreloadApi(services);
const started = await api.capture.start({
  sessionId: "interrupted",
  title: "Synthetic capture",
  flushIntervalMs: 500,
});
if (!started.ok) throw new Error("Could not start synthetic capture");
const put = services.images.put;
services.images.put = async (...args) => {
  const image = await put(...args);
  if (image.ok) {
    if (mode !== "block") process.kill(process.pid, "SIGKILL");
    writeSync(1, "published");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
  }
  return image;
};
try {
  const saved = await api.moments.captureScreenshot({});
  if (!saved.ok) throw new Error(saved.error.kind);
  if (!(await api.capture.stop()).ok) throw new Error("Could not seal capture");
} finally {
  await services.close();
}
