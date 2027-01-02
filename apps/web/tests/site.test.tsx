import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import type { Metadata } from "next";
import { GET as llmsRoute } from "../src/app/llms.txt/route";
import robotsRoute from "../src/app/robots";
import sitemapRoute from "../src/app/sitemap";
import { pages } from "../src/site";
import { renderRoute, routeMetadata, routePaths, siteMetadata } from "./render";

const root = join(import.meta.dir, "..");
const asset = (name: string) => readFileSync(join(root, "public", name));
const win = new Window({
  settings: {
    disableJavaScriptEvaluation: true,
    disableJavaScriptFileLoading: true,
    disableCSSFileLoading: true,
  },
});
const parser = new win.DOMParser();

function render(path: string) {
  return parser.parseFromString(renderRoute(path), "text/html");
}
const absolute = (url: unknown) =>
  new URL(String(url), String(siteMetadata.metadataBase)).href;

const routes = [
  "/",
  "/guides",
  "/guides/plaud-note-local-import",
  "/guides/plaud-incident-december-2026",
  "/about",
  "/faq",
  "/compare/local-first-vs-cloud-recorders",
  "/privacy",
  "/terms",
];
const docs = new Map(routes.map((path) => [path, render(path)]));
function doc(path: string) {
  const found = docs.get(path);
  if (!found) throw new Error("Missing route " + path);
  return found;
}
type Doc = ReturnType<typeof render>;
const text = (path: string) => doc(path).body.textContent ?? "";
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function graph(page: Doc) {
  const raw = page.querySelector(
    'script[type="application/ld+json"]',
  )?.textContent;
  const data: unknown = JSON.parse(raw ?? "null");
  if (!isRecord(data) || !Array.isArray(data["@graph"]))
    throw new Error("Missing JSON-LD graph");
  expect(data["@context"]).toBe("https://schema.org");
  return data["@graph"].filter(isRecord);
}
const types = (path: string) => graph(doc(path)).map((n) => n["@type"]);

const image = {
  url: "/og-image.png",
  width: 1200,
  height: 630,
  alt: "CoMinutes. Your meetings stay on your devices.",
};

test("[control:web-prerender] every route renders body content and its own search metadata", () => {
  expect(pages.map((p) => String(p.path))).toEqual(routes);
  expect(routePaths).toEqual([...routes].sort());
  expect(String(siteMetadata.metadataBase)).toBe("https://cominutes.com/");
  const titles = new Set<string>();
  for (const [path, page] of docs) {
    const url = "https://cominutes.com" + path;
    const { title, description, alternates, openGraph, twitter }: Metadata =
      routeMetadata(path);
    expect(page.documentElement.getAttribute("lang")).toBe("en-GB");
    if (typeof title !== "string" || typeof description !== "string")
      throw new Error("Missing title or description on " + path);
    expect(title.length).toBeLessThanOrEqual(60);
    titles.add(title);
    expect(description.length).toBeGreaterThan(70);
    expect(description.length).toBeLessThanOrEqual(155);
    expect(absolute(alternates?.canonical)).toBe(url);
    expect(absolute(openGraph?.url)).toBe(url);
    expect(openGraph).toMatchObject({
      title,
      description,
      siteName: "CoMinutes",
      locale: "en_GB",
      images: [image],
    });
    expect(openGraph && "type" in openGraph ? openGraph.type : "").toMatch(
      /^(website|article)$/,
    );
    expect(twitter).toEqual({
      card: "summary_large_image",
      title,
      description,
      images: [image],
    });
    expect(page.querySelectorAll("h1").length).toBe(1);
    expect(graph(page).length).toBeGreaterThan(0);
  }
  expect(titles.size).toBe(routes.length);
  expect(routeMetadata("/").title).toBe(
    "CoMinutes: Local-First, Open-Source Meeting Recorder for Mac",
  );
  expect(routeMetadata("/").description?.length).toBe(152);
  expect(routeMetadata("/about").openGraph).toMatchObject({
    type: "article",
    publishedTime: "2027-01-02",
    modifiedTime: "2027-01-02",
  });
  expect(routeMetadata("/about").authors).toEqual([{ name: "Alex Vakhitov" }]);
  expect(doc("/").querySelector("h1")?.textContent).toBe(
    "Your meetings stay on your devices.",
  );
});

test("[control:web-schema] structured data matches each route and the visible FAQ", () => {
  expect(types("/")).toEqual([
    "WebSite",
    "Organization",
    "SoftwareApplication",
  ]);
  expect(JSON.stringify(graph(doc("/")))).not.toContain("Rating");
  expect(types("/guides/plaud-note-local-import")).toEqual([
    "TechArticle",
    "BreadcrumbList",
  ]);
  expect(types("/guides/plaud-incident-december-2026")).toEqual([
    "Article",
    "BreadcrumbList",
  ]);
  expect(types("/about")).toEqual(["Article", "Person", "BreadcrumbList"]);
  expect(types("/compare/local-first-vs-cloud-recorders")).toEqual([
    "Article",
    "BreadcrumbList",
  ]);
  const faq = graph(doc("/faq")).find((n) => n["@type"] === "FAQPage");
  const entities = faq?.["mainEntity"];
  if (!Array.isArray(entities)) throw new Error("Missing FAQ entities");
  const schema = entities.filter(isRecord).map((q) => {
    const answer = q["acceptedAnswer"];
    return [q["name"], isRecord(answer) ? answer["text"] : undefined];
  });
  const visible = [...doc("/faq").querySelectorAll(".faq-item")].map((item) => [
    item.querySelector("h2")?.textContent ?? "",
    item.querySelector("p")?.textContent ?? "",
  ]);
  expect(visible.length).toBeGreaterThanOrEqual(8);
  expect(schema).toEqual(visible);
  for (const [question, answer = ""] of visible) {
    const words = answer.split(/\s+/).length;
    expect({ question, fits: words >= 40 && words <= 60, words }).toEqual({
      question,
      fits: true,
      words,
    });
  }
});

test("[control:web-404] unknown paths render the 404 page without a canonical URL", () => {
  const missing = render("/no-such-page");
  expect(missing.querySelector("h1")?.textContent).toBe("Page not found");
  expect(routeMetadata("/no-such-page")).toEqual({
    title: "Page not found | CoMinutes",
  });
  expect(siteMetadata.alternates).toBeUndefined();
});

test("[control:web-crawl] crawl files and social assets cover every route", async () => {
  expect(robotsRoute()).toEqual({
    rules: { userAgent: "*", allow: "/" },
    sitemap: "https://cominutes.com/sitemap.xml",
  });
  expect(sitemapRoute()).toEqual(
    routes.map((path) => ({
      url: "https://cominutes.com" + path,
      lastModified: "2027-01-02",
    })),
  );
  const response = llmsRoute();
  expect(response.headers.get("content-type")).toBe(
    "text/plain; charset=utf-8",
  );
  const llms = await response.text();
  for (const path of routes)
    expect(llms).toContain(`(https://cominutes.com${path})`);
  expect(llms).toContain("https://github.com/vahaah/plaud-link");
  const png = asset("og-image.png");
  expect(png.subarray(1, 4).toString()).toBe("PNG");
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1200, 630]);
  expect([...asset("favicon.ico").subarray(0, 4)]).toEqual([0, 0, 1, 0]);
});

const independence =
  'Independence notice: CoMinutes and Comonad Limited are independent and are not affiliated with, endorsed by, or sponsored by Plaud or its affiliates. "Plaud" and "Plaud Note" are trade marks of their respective owners and are used here solely to describe hardware compatibility and data migration.';
const warranty =
  "plaud-link is an independent MIT-licensed open-source interoperability project maintained separately from Comonad Limited. It is intended only for use with hardware you lawfully own to access your own recordings locally. Using third-party local tools is unsupported by the hardware manufacturer and may affect your manufacturer warranty or cloud service terms.";
const imprint =
  "CoMinutes is operated by Comonad Limited, registered in England and Wales, company number 15713725. Registered office: 71-75 Shelton Street, Covent Garden, London WC2H 9JQ. VAT number: GB 519 2326 95. Contact: hello@cominutes.com.";

test("[control:web-legal] legal notices appear verbatim where required", () => {
  for (const page of [...docs.values(), render("/missing")]) {
    expect(page.querySelector("footer")?.textContent).toContain(imprint);
    expect(
      [...page.querySelectorAll("footer nav a")].map((a) => a.textContent),
    ).toEqual([
      "Guides",
      "About",
      "FAQ",
      "Compare",
      "Architecture",
      "Privacy",
      "Terms",
      "GitHub",
      "AGPL-3.0",
    ]);
  }
  for (const path of [
    "/guides/plaud-note-local-import",
    "/guides/plaud-incident-december-2026",
    "/about",
  ])
    expect(text(path)).toContain(independence);
  expect(text("/guides/plaud-note-local-import")).toContain(warranty);
  for (const fact of ["ZB690438", "Plausible Insights OÜ", "30 days", "Resend"])
    expect(text("/privacy")).toContain(fact);
  expect(text("/terms")).toContain("Consumer Rights Act 2015");
  expect(text("/terms")).toContain("Unfair Contract Terms Act 1977");
});

test("[control:web-voice] prose avoids long dashes, semicolons, clichés and internal rule IDs", () => {
  for (const [path, page] of docs) {
    const copy = render(path);
    for (const el of copy.querySelectorAll("pre, code, script")) el.remove();
    const prose = copy.body.textContent ?? "";
    expect({ path, hit: prose.match(/.{0,30}[—–;].{0,30}/)?.[0] }).toEqual({
      path,
      hit: undefined,
    });
    expect(prose).not.toMatch(
      /military-grade|bank-level|seamless|empower|unlock|game-changing|never leave|never contacts|\bI\d\.\d/i,
    );
    for (const link of page.querySelectorAll('a[href^="/"]')) {
      const target = link.getAttribute("href")?.split("#")[0] ?? "";
      expect(routes).toContain(target);
    }
    for (const link of page.querySelectorAll('a[href^="#"]')) {
      const id = link.getAttribute("href")?.slice(1) ?? "";
      expect({ path, id, found: page.getElementById(id) !== null }).toEqual({
        path,
        id,
        found: true,
      });
    }
  }
});

test("[control:web-article] articles expose anchored headings, a contents list and labelled table cells", () => {
  const page = doc("/compare/local-first-vs-cloud-recorders");
  const ids = [...page.querySelectorAll(".prose h2")].map((h) => "#" + h.id);
  expect(ids.length).toBeGreaterThanOrEqual(3);
  for (const toc of ["nav.toc", "details.toc-mobile"])
    expect(
      [...page.querySelectorAll(toc + " a")].map((a) => a.getAttribute("href")),
    ).toEqual(ids);
  expect(page.querySelector("time")?.getAttribute("datetime")).toBe(
    "2027-01-02",
  );
  const cells = [...page.querySelectorAll("td")];
  expect(cells.length).toBeGreaterThan(0);
  expect(cells.every((c) => c.getAttribute("data-label"))).toBe(true);
});

test("[control:web-status] each demo card states its release status and the verify row links to source", () => {
  const page = doc("/");
  expect(text("/")).toContain("Coming soon for Mac · Join the waitlist");
  expect(
    [...page.querySelectorAll(".badge.status")].map((b) => b.textContent),
  ).toEqual([
    "First Mac release",
    "First Mac release",
    "Planned",
    "First Mac release",
    "Planned",
    "First Mac release",
    "Planned",
    "Planned",
    "Planned",
    "First Mac release",
  ]);
  expect(
    [...page.querySelectorAll(".verify a")].map((a) => a.getAttribute("href")),
  ).toEqual([
    "https://github.com/comonadhq/cominutes",
    "https://github.com/comonadhq/cominutes/blob/main/LICENSE",
    "https://github.com/comonadhq/cominutes/tree/main/formal",
    "https://github.com/comonadhq/cominutes/blob/main/docs/architecture.md",
  ]);
  expect(
    [...page.querySelectorAll("h2")].map((h) => h.textContent),
  ).not.toContain("Product sync");
});
