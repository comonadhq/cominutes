import { spawn } from "node:child_process";

export type RuntimeCommandRequest = {
  readonly executable: string;
  readonly args: readonly string[];
  readonly stdin?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
};

export type RuntimeCommandResponse = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
};

export type NodeCommandRunnerOptions = {
  readonly defaultTimeoutMs?: number | undefined;
  readonly maxOutputBytes?: number | undefined;
  readonly killGraceMs?: number | undefined;
};

export function createNodeCommandRunner(
  options: NodeCommandRunnerOptions = {},
): (request: RuntimeCommandRequest) => Promise<RuntimeCommandResponse> {
  const defaultTimeoutMs = Math.max(100, options.defaultTimeoutMs ?? 120_000);
  const maxOutputBytes = Math.max(1_024, options.maxOutputBytes ?? 8_388_608);
  const killGraceMs = Math.max(20, options.killGraceMs ?? 500);

  return async (
    request: RuntimeCommandRequest,
  ): Promise<RuntimeCommandResponse> => {
    if (request.signal?.aborted === true) {
      throw new Error("Command aborted before spawn");
    }

    const timeoutMs = Math.max(1, request.timeoutMs ?? defaultTimeoutMs);

    return new Promise<RuntimeCommandResponse>((resolve, reject) => {
      const child = spawn(request.executable, [...request.args], {
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let settled = false;
      let exited = false;
      let terminating = false;
      let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

      const clearForceKill = (): void => {
        if (forceKillTimer !== undefined) {
          clearTimeout(forceKillTimer);
          forceKillTimer = undefined;
        }
      };

      const markExited = (): void => {
        exited = true;
        clearForceKill();
      };

      child.once("exit", markExited);
      child.once("close", markExited);

      const terminateChild = (): void => {
        if (exited || terminating) {
          return;
        }
        terminating = true;
        try {
          child.kill("SIGTERM");
        } catch {
          return;
        }
        forceKillTimer = setTimeout(() => {
          if (!exited) {
            try {
              child.kill("SIGKILL");
            } catch {
              return;
            }
          }
        }, killGraceMs);
      };

      const cleanup = (): void => {
        clearTimeout(timeoutTimer);
        if (request.signal !== undefined) {
          request.signal.removeEventListener("abort", onAbort);
        }
      };

      const failOnce = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          child.stdin.destroy();
        } catch {
          void 0;
        }
        terminateChild();
        reject(error);
      };

      const onAbort = (): void => {
        failOnce(new Error("Command aborted by signal"));
      };

      if (request.signal !== undefined) {
        request.signal.addEventListener("abort", onAbort, { once: true });
      }

      const timeoutTimer = setTimeout(() => {
        failOnce(new Error(`Command timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      let stdinPending = request.stdin !== undefined;
      let childClosed = false;
      let pendingCloseCode: number | null = null;

      const maybeResolveClose = (): void => {
        if (settled || !childClosed || stdinPending) {
          return;
        }
        settled = true;
        cleanup();
        clearForceKill();
        resolve({
          exitCode: pendingCloseCode ?? 1,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
        });
      };

      const onStdinDone = (): void => {
        stdinPending = false;
        maybeResolveClose();
      };

      child.stdin.on("error", () => {
        stdinPending = false;
        failOnce(new Error("Command stdin write failure"));
      });
      child.stdin.once("finish", onStdinDone);
      child.stdin.once("close", onStdinDone);

      child.stdout.on("data", (chunk: Buffer) => {
        stdoutBytes += chunk.byteLength;
        if (stdoutBytes > maxOutputBytes) {
          failOnce(new Error("Command stdout exceeded maximum byte cap"));
          return;
        }
        stdoutChunks.push(chunk);
      });

      child.stdout.on("error", () => {
        failOnce(new Error("Command stdout read failure"));
      });

      child.stderr.on("data", (chunk: Buffer) => {
        stderrBytes += chunk.byteLength;
        if (stderrBytes > maxOutputBytes) {
          failOnce(new Error("Command stderr exceeded maximum byte cap"));
          return;
        }
        stderrChunks.push(chunk);
      });

      child.stderr.on("error", () => {
        failOnce(new Error("Command stderr read failure"));
      });

      child.on("error", () => {
        failOnce(new Error("Command spawn failure"));
      });

      child.on("close", (code) => {
        childClosed = true;
        pendingCloseCode = code;
        maybeResolveClose();
      });

      try {
        if (request.stdin !== undefined) {
          child.stdin.write(request.stdin);
        }
        child.stdin.end();
      } catch {
        stdinPending = false;
        failOnce(new Error("Command stdin write failure"));
      }
    });
  };
}
