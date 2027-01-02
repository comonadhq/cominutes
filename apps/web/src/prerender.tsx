import { renderToString } from "react-dom/server";
import type { HomeData } from "./App";
import { founder, published } from "./links";
import { Site } from "./Pages";
import {
  canonical,
  findPage,
  outputFile,
  pages,
  socialImage,
  structuredData,
  type Page,
} from "./site";
import { themeCss } from "./theme";

const escape = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

const named = (name: string, content: string) =>
  `<meta name="${name}" content="${escape(content)}" />`;
const og = (name: string, content: string) =>
  `<meta property="${name}" content="${escape(content)}" />`;

const imageAlt = "CoMinutes. Your meetings stay on your devices.";

function articleTags(page: Page) {
  if (page.body.kind !== "article") return [];
  return [
    og("article:published_time", published.iso),
    og("article:modified_time", published.iso),
    ...(page.body.article.author === "founder"
      ? [named("author", founder.name)]
      : []),
  ];
}

function head(page: Page | undefined) {
  const style = `<style>${themeCss}</style>`;
  if (!page)
    return [
      "<title>Page not found | CoMinutes</title>",
      named("robots", "noindex"),
      style,
    ].join("\n");
  const { title, description } = page;
  const url = canonical(page);
  return [
    `<title>${escape(title)}</title>`,
    named("description", description),
    `<link rel="canonical" href="${url}" />`,
    og("og:title", title),
    og("og:description", description),
    og("og:url", url),
    og("og:type", page.body.kind === "article" ? "article" : "website"),
    og("og:site_name", "CoMinutes"),
    og("og:locale", "en_GB"),
    og("og:image", socialImage),
    og("og:image:width", "1200"),
    og("og:image:height", "630"),
    og("og:image:alt", imageAlt),
    ...articleTags(page),
    named("twitter:card", "summary_large_image"),
    named("twitter:title", title),
    named("twitter:description", description),
    named("twitter:image", socialImage),
    named("twitter:image:alt", imageAlt),
    `<script type="application/ld+json">${structuredData(page)}</script>`,
    style,
  ].join("\n");
}

function fill(template: string, marker: string, value: string) {
  if (!template.includes(marker))
    throw new Error("Template is missing " + marker);
  return template.replace(marker, () => value);
}

export function renderPage(path: string, template: string, home: HomeData) {
  const page = findPage(path);
  const route = page?.path ?? "/404";
  const body = renderToString(<Site path={route} home={home} />);
  return fill(
    fill(template, "<!--head-->", head(page)),
    '<div id="root"></div>',
    `<div id="root" data-route="${route}">${body}</div>`,
  );
}

export function renderSite(template: string, home: HomeData) {
  return [...pages.map((p) => p.path), "/404"].map((path) => ({
    file: outputFile(path),
    html: renderPage(path, template, home),
  }));
}
