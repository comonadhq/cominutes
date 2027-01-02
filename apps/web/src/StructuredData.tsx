import { structuredData, type Page } from "./site";

export function StructuredData({ page }: { page: Page }) {
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: structuredData(page) }}
    />
  );
}
