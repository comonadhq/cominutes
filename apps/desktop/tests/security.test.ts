import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ok } from "@cominutes/core";
import { createDesktopCaptureSupervisor } from "../src/capture/index";
import {
  createDesktopCredentialStore,
  parseCloudProviderId,
  type SafeStorageAdapter,
} from "../src/credentials/index";
import {
  IPC_CHANNELS,
  createSecureWebPreferences,
  parseCredentialSetPayload,
  parsePlaudBootstrapPayload,
  parseStartCapturePayload,
  registerDesktopIpcHandlers,
  type IpcMainLike,
} from "../src/ipc";
import { createPlaudDesktopBridge } from "../src/plaud/index";
import { createTestVaultFixture } from "./helpers";

describe("Desktop Electron security defaults and typed IPC shell", () => {
  test("desktop shell keeps context isolation, sandbox, webSecurity on and nodeIntegration off [control:desktop-secure-defaults]", () => {
    const mainSource = readFileSync(
      join(import.meta.dir, "..", "src", "main.ts"),
      "utf8",
    );
    expect(mainSource).toContain("contextIsolation: true");
    expect(mainSource).toContain("sandbox: true");
    expect(mainSource).toContain("nodeIntegration: false");
    expect(mainSource).toContain("webSecurity: true");
    expect(mainSource).toContain("bootDesktopApp(");

    const prefs = createSecureWebPreferences("/app/dist/preload.js");
    expect(prefs).toEqual({
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      preload: "/app/dist/preload.js",
    });

    const preloadSource = readFileSync(
      join(import.meta.dir, "..", "src", "preload.ts"),
      "utf8",
    );
    expect(preloadSource).toContain(
      'contextBridge.exposeInMainWorld("cominutes"',
    );
    expect(preloadSource).not.toContain("node:fs");
    expect(preloadSource).not.toContain("node:child_process");
    expect(preloadSource).not.toContain("credentials:get");

    const rendererHtml = readFileSync(
      join(import.meta.dir, "..", "src", "renderer", "index.html"),
      "utf8",
    );
    expect(rendererHtml).toContain("default-src 'self'");
    expect(rendererHtml).toContain("script-src 'self'");
    expect(rendererHtml).toContain("media-src 'self' cominutes-media: blob:");
    expect(rendererHtml).toContain("object-src 'none'");
  });

  test("IPC handlers validate untrusted renderer payloads and never expose raw credential secrets", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-ipc-"));
    const fixture = await createTestVaultFixture(join(workDir, "vault"));
    try {
      const fakeSafeStorage: SafeStorageAdapter = {
        isEncryptionAvailable: () => true,
        encryptString: (text) => Buffer.from(`enc:${text}`, "utf8"),
        decryptString: (buf) => buf.toString("utf8").replace(/^enc:/, ""),
      };

      const capture = createDesktopCaptureSupervisor({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        stagingRootDir: join(workDir, "staging"),
        platform: "linux",
      });
      const plaud = createPlaudDesktopBridge({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        runner: {
          async exec() {
            return ok({ exitCode: 0, stdout: "peripherals=0\n", stderr: "" });
          },
        },
      });
      const credentials = createDesktopCredentialStore({
        filePath: join(workDir, "creds.enc.json"),
        safeStorage: fakeSafeStorage,
        nowMs: () => 5_000,
      });

      const handlers = new Map<
        string,
        (event: unknown, ...args: unknown[]) => unknown
      >();
      const fakeIpcMain: IpcMainLike = {
        handle(channel, listener) {
          handlers.set(channel, listener);
        },
      };

      const registered = registerDesktopIpcHandlers(fakeIpcMain, {
        capture,
        plaud,
        credentials,
      });

      expect(registered.some((ch) => ch.includes("credentials:get"))).toBe(
        false,
      );
      expect(handlers.has(IPC_CHANNELS.credentialsListStatuses)).toBe(true);
      expect(handlers.has(IPC_CHANNELS.credentialsSet)).toBe(true);
      expect(handlers.has(IPC_CHANNELS.credentialsClear)).toBe(true);

      const syntheticApiKey = "synthetic-ipc-openai-key-0001";
      const setHandler = handlers.get(IPC_CHANNELS.credentialsSet);
      const setRes = await setHandler?.(
        {},
        {
          providerId: "cloud:openai",
          secret: syntheticApiKey,
        },
      );
      expect(setRes).toEqual({
        ok: true,
        value: {
          providerId: "cloud:openai",
          configured: true,
          updatedAtMs: 5_000,
        },
      });
      expect(JSON.stringify(setRes)).not.toContain(syntheticApiKey);

      const listHandler = handlers.get(IPC_CHANNELS.credentialsListStatuses);
      const listRes = await listHandler?.({});
      expect(JSON.stringify(listRes)).not.toContain(syntheticApiKey);

      const badProviderRes = await setHandler?.(
        {},
        {
          providerId: "cloud:unknown",
          secret: syntheticApiKey,
        },
      );
      expect(badProviderRes).toEqual({
        ok: false,
        error: {
          kind: "ipc-invalid-input",
          field: "providerId",
          message: "Unsupported cloud provider identifier",
        },
      });

      expect(parseStartCapturePayload(null).ok).toBe(false);
      expect(
        parseStartCapturePayload({
          sessionId: "s-1",
          title: "Sync",
          mode: "invalid-mode",
        }).ok,
      ).toBe(false);
      expect(
        parsePlaudBootstrapPayload({ deviceId: "dev-1", userToken: "" }).ok,
      ).toBe(false);
      expect(
        parseCredentialSetPayload({
          providerId: "cloud:openai",
          secret: "   ",
        }).ok,
      ).toBe(false);
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("IPC and credential parsers satisfy exact structural equality and id-right law [control:desktop-ipc-validation]", () => {
    const id = <T>(x: T): T => x;

    const validStart = {
      sessionId: "sess-01",
      title: "Architecture Review",
      mode: "auto",
      flushIntervalMs: 1500,
    };
    expect(parseStartCapturePayload(validStart)).toEqual({
      ok: true,
      value: {
        sessionId: "sess-01",
        title: "Architecture Review",
        mode: "auto",
        flushIntervalMs: 1500,
      },
    });
    expect(parseStartCapturePayload(id(validStart))).toEqual(
      parseStartCapturePayload(validStart),
    );
    expect(parseStartCapturePayload(null)).toEqual({
      ok: false,
      error: {
        kind: "ipc-invalid-input",
        field: "payload",
        message: "Capture start payload must be an object",
      },
    });

    const validBootstrap = {
      deviceId: "plaud-01",
      userToken: "synthetic-token-1",
      apiBase: "https://api.plaud.test",
    };
    expect(parsePlaudBootstrapPayload(validBootstrap)).toEqual({
      ok: true,
      value: {
        deviceId: "plaud-01",
        userToken: "synthetic-token-1",
        apiBase: "https://api.plaud.test",
      },
    });
    expect(parsePlaudBootstrapPayload(id(validBootstrap))).toEqual(
      parsePlaudBootstrapPayload(validBootstrap),
    );

    const validCred = {
      providerId: "cloud:openai",
      secret: "synthetic-key-42",
    };
    expect(parseCredentialSetPayload(validCred)).toEqual({
      ok: true,
      value: {
        providerId: "cloud:openai",
        secret: "synthetic-key-42",
      },
    });
    expect(parseCredentialSetPayload(id(validCred))).toEqual(
      parseCredentialSetPayload(validCred),
    );

    expect(parseCloudProviderId("cloud:openai")).toEqual({
      ok: true,
      value: "cloud:openai",
    });
    expect(parseCloudProviderId(id("cloud:openai"))).toEqual(
      parseCloudProviderId("cloud:openai"),
    );
    expect(parseCloudProviderId("cloud:unknown")).toEqual({
      ok: false,
      error: {
        kind: "invalid-provider",
        message: "Unknown cloud provider identifier",
      },
    });

    const preload = "/app/dist/preload.js";
    expect(createSecureWebPreferences(preload)).toEqual({
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      preload,
    });
    expect(createSecureWebPreferences(id(preload))).toEqual(
      createSecureWebPreferences(preload),
    );
  });
});
