import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { wgslVitePlugin } from "@vgpu/wgsl/loader-vite";
import react from "@vitejs/plugin-react";
import {
  build,
  defineConfig,
  isRunnableDevEnvironment,
  type Plugin,
  type ResolvedConfig,
} from "vite";
import { buildIndex } from "./search-index.ts";

const db = new DatabaseSync(":memory:");
const index = buildIndex(db);
db.close();

type Renderer = {
  renderAll: (template: string) => { file: string; html: string }[];
  renderOne: (path: string, template: string) => string;
};
function isRenderer(value: unknown): value is Renderer {
  return (
    typeof value === "object" &&
    value !== null &&
    "renderAll" in value &&
    typeof value.renderAll === "function" &&
    "renderOne" in value &&
    typeof value.renderOne === "function"
  );
}
function renderer(value: unknown) {
  if (!isRenderer(value)) throw new Error("Missing pre-render entry");
  return value;
}

const entry = "src/entry-server.ts";

const clientOnly: Plugin = {
  name: "cominutes-client-only",
  enforce: "pre",
  resolveId: (id) => (id === "./gpu/renderer" ? "\0client-only" : null),
  load: (id) => (id === "\0client-only" ? "export {};" : null),
};

function prerender(): Plugin {
  let config: ResolvedConfig;
  return {
    name: "cominutes-prerender",
    configResolved(resolved) {
      config = resolved;
    },
    configureServer(server) {
      return () => {
        server.middlewares.use(async (req, res, next) => {
          const environment = server.environments.ssr;
          if (
            !req.url ||
            !environment ||
            !isRunnableDevEnvironment(environment)
          )
            return next();
          try {
            const source = readFileSync(
              join(config.root, "index.html"),
              "utf8",
            );
            const template = await server.transformIndexHtml(req.url, source);
            const { renderOne } = renderer(
              await environment.runner.import("/" + entry),
            );
            const path = new URL(req.url, "http://localhost").pathname;
            res.setHeader("Content-Type", "text/html");
            res.end(renderOne(path, template));
          } catch (error) {
            next(error);
          }
        });
      };
    },
    async closeBundle() {
      if (config.command !== "build") return;
      const outDir = resolve(config.root, config.build.outDir);
      const serverDir = join(config.root, "node_modules/.prerender");
      await build({
        configFile: false,
        root: config.root,
        logLevel: "warn",
        plugins: [clientOnly, react()],
        define: { __POSTINGS__: JSON.stringify(index) },
        publicDir: false,
        ssr: { noExternal: true },
        build: {
          ssr: entry,
          outDir: serverDir,
          emptyOutDir: true,
          rollupOptions: { output: { entryFileNames: "entry.mjs" } },
        },
      });
      const { renderAll } = renderer(
        await import(pathToFileURL(join(serverDir, "entry.mjs")).href),
      );
      const template = readFileSync(join(outDir, "index.html"), "utf8");
      for (const { file, html } of renderAll(template)) {
        const target = join(outDir, file);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, html);
      }
    },
  };
}

export default defineConfig({
  appType: "mpa",
  plugins: [react(), tailwindcss(), wgslVitePlugin(), prerender()],
  define: { __POSTINGS__: JSON.stringify(index) },
});
