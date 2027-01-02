import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("mobile shell uses Expo Dev Build metadata", () => {
  const app: unknown = JSON.parse(
    readFileSync(join(import.meta.dir, "..", "app.json"), "utf8"),
  );
  expect(app).toMatchObject({ expo: { slug: "cominutes" } });
});

test("Expo declares iOS background audio and Android microphone service permissions", () => {
  const app: unknown = JSON.parse(
    readFileSync(join(import.meta.dir, "..", "app.json"), "utf8"),
  );
  expect(app).toMatchObject({
    expo: {
      ios: {
        infoPlist: {
          UIBackgroundModes: ["audio"],
          NSMicrophoneUsageDescription: expect.stringContaining("record"),
        },
      },
      android: {
        permissions: expect.arrayContaining([
          "android.permission.RECORD_AUDIO",
          "android.permission.FOREGROUND_SERVICE",
          "android.permission.FOREGROUND_SERVICE_MICROPHONE",
        ]),
      },
    },
  });
});
