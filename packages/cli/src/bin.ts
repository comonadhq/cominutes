#!/usr/bin/env bun
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createBlobStore, createVaultRepository } from "@cominutes/core";
import {
  createBunBlobFsAdapter,
  createBunSqliteAdapter,
  createNodeCryptoAdapter,
} from "@cominutes/runtime/bun";
import {
  CLI_VERSION,
  formatCliError,
  formatHelpText,
  parseCliArgs,
  runCli,
} from "./commands";

type ExtractedVaultArgs =
  | {
      readonly ok: true;
      readonly vaultDir: string;
      readonly commandArgs: readonly string[];
    }
  | {
      readonly ok: false;
      readonly message: string;
    };

function extractVaultFlag(argv: readonly string[]): ExtractedVaultArgs {
  const defaultVaultDir =
    process.env["COMINUTES_VAULT_DIR"] ??
    join(homedir(), ".cominutes", "vault");
  const commandArgs: string[] = [];
  let vaultDir = defaultVaultDir;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === undefined) continue;
    if (token === "--vault") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        return { ok: false, message: "Missing value for --vault" };
      }
      vaultDir = next;
      i += 1;
      continue;
    }
    commandArgs.push(token);
  }
  return { ok: true, vaultDir, commandArgs };
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

async function main(): Promise<number> {
  const rawArgs = process.argv.slice(2);
  const wantsJson = rawArgs.includes("--json");

  const extracted = extractVaultFlag(rawArgs);
  if (!extracted.ok) {
    process.stderr.write(
      formatCliError("invalid_input", extracted.message, wantsJson),
    );
    return 1;
  }

  const parsed = parseCliArgs(extracted.commandArgs);
  if (!parsed.ok) {
    process.stderr.write(
      formatCliError(parsed.error.code, parsed.error.message, wantsJson),
    );
    return 1;
  }

  if (parsed.value.kind === "help") {
    process.stdout.write(`${formatHelpText()}\n`);
    return 0;
  }

  if (parsed.value.kind === "version") {
    process.stdout.write(`cominutes ${CLI_VERSION}\n`);
    return 0;
  }

  let sql: ReturnType<typeof createBunSqliteAdapter>;
  try {
    mkdirSync(extracted.vaultDir, { recursive: true });
    sql = createBunSqliteAdapter(join(extracted.vaultDir, "vault.sqlite"));
  } catch (cause) {
    process.stderr.write(
      formatCliError(
        "invalid_input",
        `Failed to open vault at "${extracted.vaultDir}": ${errorMessage(cause)}`,
        wantsJson,
      ),
    );
    return 1;
  }

  const repo = createVaultRepository(sql);
  const crypto = createNodeCryptoAdapter();
  let tempSeq = 0;
  const blobStore = createBlobStore({
    fs: createBunBlobFsAdapter(extracted.vaultDir),
    hash: crypto,
    nextTempName: () => `cli-${process.pid}-${Date.now()}-${++tempSeq}`,
  });

  try {
    const initRes = await repo.initialize();
    if (!initRes.ok) {
      process.stderr.write(
        formatCliError(
          "invalid_input",
          `Failed to initialize vault: ${initRes.error.kind}`,
          wantsJson,
        ),
      );
      return 1;
    }
    const result = await runCli(extracted.commandArgs, {
      sql,
      repo,
      nowMs: () => Date.now(),
      stdout: (text) => {
        process.stdout.write(text);
      },
      stderr: (text) => {
        process.stderr.write(text);
      },
      vaultDir: extracted.vaultDir,
      blobStore,
      hash: crypto,
    });
    return result.exitCode;
  } finally {
    sql.close();
  }
}

if (import.meta.main) {
  const exitCode = await main();
  process.exit(exitCode);
}
