import { expect, test } from "bun:test";
import {
  mkdirSync,
  readFileSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import config from "../next.config";

test("[control:web-deploy] Vercel scopes multi-commit pushes to landing inputs", () => {
  const cwd = mkdtempSync(join(tmpdir(), "web-deploy-"));
  const env = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", HOME: cwd };
  function git(...args: string[]) {
    const result = Bun.spawnSync(["git", ...args], { cwd, env });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  }
  function commit(path: string, contents = "sample") {
    const file = join(cwd, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
    git("add", path);
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture",
      "commit",
      "-qm",
      "sample",
    );
    return git("rev-parse", "HEAD");
  }
  function ignored(previous: string) {
    return Bun.spawnSync(["sh", join(import.meta.dir, "../ignore-build.sh")], {
      cwd: join(cwd, "apps/web"),
      env: {
        ...env,
        VERCEL_GIT_PREVIOUS_SHA: previous,
        VERCEL_ENV: previous ? "production" : "preview",
      },
    }).exitCode;
  }
  try {
    git("init", "-q", "-b", "feature");
    const base = commit("apps/web/next.config.ts");
    git("update-ref", "refs/remotes/origin/main", base);
    commit("apps/desktop/src/main.ts");
    commit("packages/hub/src/index.ts");
    const other = commit("bun.lock");
    expect(ignored(base)).toBe(0);
    expect(ignored("")).toBe(0);
    commit("apps/web/src/App.tsx");
    const docs = commit("docs/guide.md");
    expect(ignored(other)).toBe(1);
    expect(ignored("")).toBe(1);
    git("branch", "main", base);
    git("update-ref", "-d", "refs/remotes/origin/main");
    git(
      "config",
      "url." + cwd + ".insteadOf",
      "https://github.com/comonadhq/cominutes.git",
    );
    expect(ignored("")).toBe(1);
    git("branch", "-f", "main", docs);
    commit("apps/mobile/app.tsx");
    expect(ignored("")).toBe(0);
    const api = commit("apps/web/src/app/api/waitlist/route.ts");
    expect(ignored(docs)).toBe(1);
    const theme = commit("packages/ui/src/tokens/index.ts");
    expect(ignored(api)).toBe(1);
    commit("formal/LocalOnlyBarrier.tla");
    expect(ignored(theme)).toBe(1);
    const catalog = (react: string, electron: string) =>
      JSON.stringify({ workspaces: { catalog: { react, electron } } });
    commit(
      "apps/web/package.json",
      JSON.stringify({ dependencies: { react: "catalog:" } }),
    );
    commit("packages/ui/package.json", "{}");
    commit("packages/contracts/package.json", "{}");
    const initial = commit("package.json", catalog("19.2.2", "45.8.2"));
    const desktop = commit("package.json", catalog("19.2.2", "45.8.3"));
    expect(ignored(initial)).toBe(0);
    commit("package.json", catalog("19.2.3", "45.8.3"));
    expect(ignored(desktop)).toBe(1);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

const vercel = (file: string): unknown =>
  JSON.parse(readFileSync(join(import.meta.dir, file), "utf8"));

async function headersFor(host: string) {
  const rules = (await config.headers?.()) ?? [];
  return rules
    .filter((rule) =>
      (rule.has ?? []).every(
        (c) => c.type === "host" && new RegExp(`^(?:${c.value})$`).test(host),
      ),
    )
    .flatMap((rule) => rule.headers);
}
async function header(host: string, key: string) {
  return (await headersFor(host))
    .filter((h) => h.key === key)
    .map((h) => h.value);
}

test("[control:web-vercel] Vercel builds the Next.js app and Next proxies only Plausible", async () => {
  expect(vercel("../../../vercel.json")).toEqual({
    $schema: "https://openapi.vercel.sh/vercel.json",
    framework: "nextjs",
    installCommand: "bun install --frozen-lockfile",
    buildCommand: "bun run --cwd apps/web build",
    outputDirectory: "apps/web/.next",
    ignoreCommand: "sh apps/web/ignore-build.sh",
  });
  expect(vercel("../vercel.json")).toEqual({
    $schema: "https://openapi.vercel.sh/vercel.json",
    framework: "nextjs",
    installCommand: "cd ../.. && bun install --frozen-lockfile",
    buildCommand: "bun run build",
    outputDirectory: ".next",
    ignoreCommand: "sh ignore-build.sh",
  });
  expect(config.trailingSlash).toBe(false);
  expect(await config.rewrites?.()).toEqual([
    {
      source: "/js/script.js",
      destination:
        "https://plausible.io/js/script.outbound-links.file-downloads.js",
    },
    { source: "/api/event", destination: "https://plausible.io/api/event" },
  ]);
});

test("[control:web-noindex] only vercel.app hosts receive the noindex header", async () => {
  const robots = (host: string) => header(host, "X-Robots-Tag");
  expect(await robots("cominutes.vercel.app")).toEqual(["noindex, nofollow"]);
  expect(await robots("cominutes.com")).toEqual([]);
  expect(await robots("cominutesxvercel.app")).toEqual([]);
  expect(await robots("cominutes.vercel.app.example.com")).toEqual([]);
});

test("[control:web-csp] every host gets a same-origin content security policy", async () => {
  for (const host of ["cominutes.com", "cominutes.vercel.app"]) {
    const [policy, ...rest] = await header(host, "Content-Security-Policy");
    expect(rest).toEqual([]);
    expect(policy?.split("; ")).toEqual([
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      "connect-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ]);
    expect(await header(host, "Referrer-Policy")).toEqual(["no-referrer"]);
    expect(await header(host, "X-Content-Type-Options")).toEqual(["nosniff"]);
  }
});
