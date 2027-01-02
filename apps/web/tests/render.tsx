import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { Metadata } from "next";
import { type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import RootLayout, { metadata as rootMetadata } from "../src/app/layout";
import NotFound, { metadata as missingMetadata } from "../src/app/not-found";

const app = join(import.meta.dir, "../src/app");

type RouteModule = { default: () => ReactNode; metadata: Metadata };

function isRoute(value: unknown): value is RouteModule {
  return (
    typeof value === "object" &&
    value !== null &&
    "default" in value &&
    typeof value.default === "function" &&
    "metadata" in value &&
    typeof value.metadata === "object"
  );
}

const missing: RouteModule = { default: NotFound, metadata: missingMetadata };

const modules = new Map<string, RouteModule>();
for (const file of readdirSync(app, { recursive: true, encoding: "utf8" })) {
  if (!file.endsWith("page.tsx")) continue;
  const loaded: unknown = await import(join(app, file));
  if (!isRoute(loaded)) throw new Error("Incomplete route " + file);
  const path = "/" + file.replace(/\/?page\.tsx$/, "");
  modules.set(path, loaded);
}

export const routePaths = [...modules.keys()].sort();
export const siteMetadata = rootMetadata;

export function routeMetadata(path: string) {
  return (modules.get(path) ?? missing).metadata;
}

export function renderRoute(path: string) {
  const { default: Page } = modules.get(path) ?? missing;
  return renderToString(
    <RootLayout>
      <Page />
    </RootLayout>,
  );
}
