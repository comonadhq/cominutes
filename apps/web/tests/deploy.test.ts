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
    const base = commit("apps/web/index.html");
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
    const api = commit("api/waitlist.ts");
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

type Rule = {
  source: string;
  destination?: string;
  has?: { type: string; value: string }[];
  headers?: { key: string; value: string }[];
};
const vercel: {
  buildCommand: string;
  outputDirectory: string;
  ignoreCommand: string;
  cleanUrls: boolean;
  trailingSlash: boolean;
  rewrites: Rule[];
  headers: Rule[];
} = JSON.parse(
  readFileSync(join(import.meta.dir, "../../../vercel.json"), "utf8"),
);

test("[control:web-vercel] Vercel serves clean static routes and proxies only Plausible", () => {
  expect(vercel.buildCommand).toBe("bun run --cwd apps/web build");
  expect(vercel.outputDirectory).toBe("apps/web/dist");
  expect(vercel.ignoreCommand).toBe("sh apps/web/ignore-build.sh");
  expect([vercel.cleanUrls, vercel.trailingSlash]).toEqual([true, false]);
  expect(vercel.rewrites).toEqual([
    {
      source: "/js/script.js",
      destination:
        "https://plausible.io/js/script.outbound-links.file-downloads.js",
    },
    { source: "/api/event", destination: "https://plausible.io/api/event" },
  ]);
});

test("[control:web-noindex] only vercel.app hosts receive the noindex header", () => {
  const robots = (host: string) =>
    vercel.headers
      .filter((rule) =>
        (rule.has ?? []).every(
          (c) => c.type === "host" && new RegExp(`^(?:${c.value})$`).test(host),
        ),
      )
      .flatMap((rule) => rule.headers ?? [])
      .filter((h) => h.key === "X-Robots-Tag")
      .map((h) => h.value);
  expect(robots("cominutes.vercel.app")).toEqual(["noindex, nofollow"]);
  expect(robots("cominutes.com")).toEqual([]);
  expect(robots("cominutesxvercel.app")).toEqual([]);
});
