import type { MetadataRoute } from "next";
import { published } from "../links";
import { canonical, pages } from "../site";

export default function sitemap(): MetadataRoute.Sitemap {
  return pages.map((page) => ({
    url: canonical(page),
    lastModified: published.iso,
  }));
}
