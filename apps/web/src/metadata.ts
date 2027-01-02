import type { Metadata } from "next";
import { founder, published } from "./links";
import type { Page } from "./site";

const image = {
  url: "/og-image.png",
  width: 1200,
  height: 630,
  alt: "CoMinutes. Your meetings stay on your devices.",
};

export function pageMetadata({
  path,
  title,
  description,
  body,
}: Page): Metadata {
  const shared = {
    title,
    description,
    url: path,
    siteName: "CoMinutes",
    locale: "en_GB",
    images: [image],
  };
  const byFounder =
    body.kind === "article" && body.article.author === "founder";
  return {
    title,
    description,
    alternates: { canonical: path },
    ...(byFounder ? { authors: [{ name: founder.name }] } : {}),
    openGraph:
      body.kind === "article"
        ? {
            ...shared,
            type: "article",
            publishedTime: published.iso,
            modifiedTime: published.iso,
          }
        : { ...shared, type: "website" },
    twitter: {
      card: "summary_large_image",
      title,
      description,
      images: [image],
    },
  };
}
