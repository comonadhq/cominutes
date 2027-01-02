import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const FORBIDDEN = [
  "Correla",
  "Shocking Energy",
  "Meulyn",
  "Cadae",
  "Jobway",
  "Almetia",
  "Nech",
  "Vetro",
];

const PUBLIC_CONTACTS = [
  ["hello", "cominutes.com"],
  ["privacy", "plaud.ai"],
].map((parts) => parts.join("@"));

const SKIP = new Set([
  "node_modules",
  ".git",
  ".cursor",
  "dist",
  ".next",
  ".turbo",
  "pack-stage",
  "release",
]);

function walk(dir: string, files: string[]): void {
  for (const entry of readdirSync(dir)) {
    if (SKIP.has(entry)) continue;
    const path = join(dir, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) {
      walk(path, files);
      continue;
    }
    if (path.endsWith("tooling/docs-check.ts")) continue;
    if (/\.(?:md|ts|tsx|json|yml|yaml|toml|txt|xml|html)$/.test(entry))
      files.push(path);
  }
}

function main(): number {
  const files: string[] = [];
  walk(process.cwd(), files);
  let failed = 0;
  const adrIndex = readFileSync("docs/adr/README.md", "utf8");
  for (const name of [
    "0001-plaud-oss-module.md",
    "0002-storage-sync-and-hub-topology.md",
    "0003-decentralised-workers-and-inference.md",
    "0004-clients-voiceprints-and-people.md",
    "0005-local-api-and-mcp-access.md",
    "0006-hosted-and-web-stack.md",
  ]) {
    if (!adrIndex.includes(name)) {
      process.stderr.write(`docs: ADR index missing ${name}\n`);
      failed = 1;
    }
  }
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const name of FORBIDDEN) {
      if (text.includes(name)) {
        process.stderr.write(`docs: forbidden name ${name} in ${file}\n`);
        failed = 1;
      }
    }
    const addresses =
      text.match(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi) ?? [];
    if (addresses.some((address) => !PUBLIC_CONTACTS.includes(address))) {
      if (!file.endsWith("LICENSE") && !file.includes("docs/adr/")) {
        process.stderr.write(`docs: email-like string in ${file}\n`);
        failed = 1;
      }
    }
  }
  if (failed === 0) process.stdout.write("docs: index, links and names ok\n");
  return failed;
}

if (import.meta.main) {
  process.exit(main());
}
