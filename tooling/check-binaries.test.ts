import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "check-binaries.ts");
const binary = new Uint8Array([0, 1, 2, 3, 255, 0]);

function scan(files: Record<string, string | Uint8Array>) {
  const root = mkdtempSync(join(tmpdir(), "binaries-"));
  const repo = join(root, "repo");
  const probes = join(root, "probes");
  try {
    mkdirSync(repo);
    writeFileSync(probes, "");
    writeFileSync(
      join(root, "file"),
      `#!/bin/sh\necho probe >> "${probes}"\nexec "${Bun.which("file")}" "$@"\n`,
      { mode: 0o755 },
    );
    Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
    for (const [path, contents] of Object.entries(files)) {
      writeFileSync(join(repo, path), contents);
    }
    Bun.spawnSync(["git", "add", "."], { cwd: repo });
    const result = Bun.spawnSync([process.execPath, script], {
      cwd: repo,
      env: { ...process.env, PATH: `${root}:${process.env.PATH}` },
    });
    return {
      status: result.exitCode,
      output: result.stdout.toString() + result.stderr.toString(),
      probes: readFileSync(probes, "utf8").split("\n").length - 1,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const texts = Object.fromEntries(
  Array.from({ length: 250 }, (_, i) => [`note-${i}.txt`, "sample\n"]),
);

test("the binary check probes tracked files in batches", () => {
  const { status, output, probes } = scan({ ...texts, LICENSE: binary });
  expect(status).toBe(0);
  expect(output).toBe("binaries: 0 tracked binary files\n");
  expect(probes).toBeGreaterThan(0);
  expect(probes).toBeLessThan(10);
});

test("the binary check names each binary file across batches", () => {
  const { status, output } = scan({
    ...texts,
    "a.bin": binary,
    "z.bin": binary,
  });
  expect(status).toBe(1);
  expect(output).toBe(
    "binary file not allowed: a.bin\nbinary file not allowed: z.bin\n",
  );
});

test("the binary check passes an empty repository", () => {
  expect(scan({}).status).toBe(0);
});
