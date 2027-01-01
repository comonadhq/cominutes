import { writeSync } from "node:fs";
import type { Result } from "./result";

export interface GateLeg {
  readonly name: string;
  readonly command: string;
}

export type LegOutcome =
  | { readonly kind: "pass" }
  | { readonly kind: "exit"; readonly code: number }
  | { readonly kind: "signal"; readonly signal: string };

export interface GateResult {
  readonly leg: GateLeg;
  readonly outcome: LegOutcome | { readonly kind: "skip" };
  readonly seconds: number;
}

export type ParseLegsResult = Result<readonly GateLeg[], string>;

const USAGE = 'usage: bun tooling/gates.ts "<name>=<command>" ...';

export function parseLegs(args: readonly string[]): ParseLegsResult {
  if (args.length === 0) return { ok: false, error: "no leg given" };
  const legs: GateLeg[] = [];
  for (const [at, arg] of args.entries()) {
    const split = arg.indexOf("=");
    const where = `argument ${at + 1} ${JSON.stringify(arg)}`;
    if (split === -1) return { ok: false, error: `${where} has no "="` };
    const name = arg.slice(0, split);
    const command = arg.slice(split + 1);
    if (name === "") return { ok: false, error: `${where} has an empty name` };
    if (command.trim() === "") {
      return { ok: false, error: `${where} has an empty command` };
    }
    legs.push({ name, command });
  }
  return { ok: true, value: legs };
}

function printLine(text: string): void {
  writeSync(1, `${text}\n`);
}

async function spawnLeg(leg: GateLeg): Promise<LegOutcome> {
  const child = Bun.spawn(["bash", "-c", leg.command], {
    stdio: ["inherit", "inherit", "inherit"],
  });
  const code = await child.exited;
  if (child.signalCode !== null) {
    return { kind: "signal", signal: String(child.signalCode) };
  }
  return code === 0 ? { kind: "pass" } : { kind: "exit", code };
}

async function main(args: readonly string[]): Promise<number> {
  const parsed = parseLegs(args);
  if (!parsed.ok) {
    writeSync(2, `gates: ${parsed.error}\n${USAGE}\n`);
    return 2;
  }
  let failed = 0;
  for (const leg of parsed.value) {
    printLine(`--- ${leg.name}: ${leg.command}`);
    const started = performance.now();
    const outcome = await spawnLeg(leg);
    const seconds = ((performance.now() - started) / 1000).toFixed(2);
    switch (outcome.kind) {
      case "pass":
        printLine(`PASS ${leg.name} (${seconds} s)`);
        break;
      case "exit":
        failed += 1;
        printLine(`FAIL ${leg.name}: exit ${outcome.code} (${seconds} s)`);
        break;
      case "signal":
        failed += 1;
        printLine(
          `FAIL ${leg.name}: killed by ${outcome.signal} (${seconds} s)`,
        );
        break;
      default: {
        const exhaustive: never = outcome;
        return exhaustive;
      }
    }
  }
  return failed === 0 ? 0 : 1;
}

if (import.meta.main) {
  process.exit(await main(Bun.argv.slice(2)));
}
