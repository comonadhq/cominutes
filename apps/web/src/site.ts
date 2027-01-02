import { about } from "./content/about";
import type { Article } from "./content/blocks";
import { compare } from "./content/compare";
import { faqs } from "./content/faq";
import { privacy, terms } from "./content/legal";
import { plaudImport } from "./content/plaud-import";
import { plaudIncident } from "./content/plaud-incident";
import {
  company,
  contact,
  founder,
  licence,
  origin,
  published,
  repo,
} from "./links";

export type Body =
  | { kind: "guides" }
  | { kind: "faq" }
  | { kind: "article"; schema: "Article" | "TechArticle"; article: Article }
  | { kind: "legal"; article: Article };

type Summary = {
  path: string;
  crumb: string;
  title: string;
  description: string;
};
export type HomePage = Summary & { body: { kind: "home" } };
export type ContentPage = Summary & { body: Body };
export type Page = HomePage | ContentPage;

export const homePage: HomePage = {
  path: "/",
  crumb: "Home",
  title: "CoMinutes: Local-First, Open-Source Meeting Recorder for Mac",
  description:
    "CoMinutes is an open-source, local-first meeting recorder for Mac. Record, search transcripts and import Plaud Note recordings over Bluetooth. AGPL-3.0.",
  body: { kind: "home" },
};
export const guidesPage: ContentPage = {
  path: "/guides",
  crumb: "Guides",
  title: "Guides to Local-First Meeting Recording | CoMinutes",
  description:
    "Guides on importing Plaud Note recordings locally, the December 2026 Plaud incident, local-first vs cloud recorders and why CoMinutes exists.",
  body: { kind: "guides" },
};
export const importPage: ContentPage = {
  path: "/guides/plaud-note-local-import",
  crumb: "Plaud Note local import",
  title: "Use a Plaud Note Locally on Mac with plaud-link | CoMinutes",
  description:
    "Pull Plaud Note recordings to your Mac over Bluetooth with plaud-link, or import a Plaud export ZIP into CoMinutes. Not affiliated with Plaud.",
  body: { kind: "article", schema: "TechArticle", article: plaudImport },
};
export const incidentPage: ContentPage = {
  path: "/guides/plaud-incident-december-2026",
  crumb: "Plaud incident, December 2026",
  title: "Plaud Cybersecurity Incident, December 2026: What It Means",
  description:
    "What Plaud disclosed about its December 2026 cybersecurity incident, what data was accessed, and how to keep meeting recordings on your own devices.",
  body: { kind: "article", schema: "Article", article: plaudIncident },
};
export const aboutPage: ContentPage = {
  path: "/about",
  crumb: "About",
  title: "Why I Built CoMinutes: Local Notes and Lasting Hardware",
  description:
    "Alex Vakhitov on why CoMinutes keeps recordings and transcripts on your own devices, and why Plaud Note hardware should stay useful without a vendor cloud.",
  body: { kind: "article", schema: "Article", article: about },
};
export const faqPage: ContentPage = {
  path: "/faq",
  crumb: "FAQ",
  title: "CoMinutes FAQ: Local-First Meeting Recording on Mac",
  description:
    "Answers about CoMinutes: Mac support, the AGPL-3.0 licence, local transcription, Plaud Note import, privacy defaults and the Mac waitlist.",
  body: { kind: "faq" },
};
export const comparePage: ContentPage = {
  path: "/compare/local-first-vs-cloud-recorders",
  crumb: "Local-first vs cloud recorders",
  title: "Local-First vs Cloud AI Voice Recorders | CoMinutes",
  description:
    "How a local-first, open-source recorder differs from cloud AI voice recorders on storage, transcription, export and hardware reuse.",
  body: { kind: "article", schema: "Article", article: compare },
};
export const privacyPage: ContentPage = {
  path: "/privacy",
  crumb: "Privacy",
  title: "Privacy Policy | CoMinutes",
  description:
    "How Comonad Limited handles personal data on cominutes.com, including the Mac waitlist, cookieless analytics, retention and your UK GDPR rights.",
  body: { kind: "legal", article: privacy },
};
export const termsPage: ContentPage = {
  path: "/terms",
  crumb: "Terms",
  title: "Terms of Use | CoMinutes",
  description:
    "Terms of use for the cominutes.com website, operated by Comonad Limited. The CoMinutes software is licensed separately under GNU AGPL-3.0.",
  body: { kind: "legal", article: terms },
};

export const pages: readonly Page[] = [
  homePage,
  guidesPage,
  importPage,
  incidentPage,
  aboutPage,
  faqPage,
  comparePage,
  privacyPage,
  termsPage,
];

export function breadcrumbs(page: Page) {
  const trail = [{ name: "Home", path: "/" }];
  if (page.path.startsWith("/guides/"))
    trail.push({ name: "Guides", path: "/guides" });
  if (page.path !== "/") trail.push({ name: page.crumb, path: page.path });
  return trail;
}

export const guides = pages.flatMap((page) =>
  page.body.kind === "article" ? [{ page, article: page.body.article }] : [],
);

export const socialImage = origin + "/og-image.png";
export const canonical = (page: Page) => origin + page.path;

const orgRef = { "@id": origin + "/#organization" };
const personRef = { "@id": origin + "/about#founder" };
const organization = {
  "@type": "Organization",
  ...orgRef,
  name: company.name,
  url: origin + "/",
  email: contact,
  vatID: company.vat.replaceAll(" ", ""),
  identifier: {
    "@type": "PropertyValue",
    propertyID: "Companies House company number",
    value: company.number,
  },
  address: {
    "@type": "PostalAddress",
    streetAddress: company.street,
    addressLocality: company.locality,
    postalCode: company.postcode,
    addressCountry: "GB",
  },
  sameAs: ["https://github.com/comonadhq"],
};
const publisher = {
  "@type": "Organization",
  ...orgRef,
  name: company.name,
  url: origin + "/",
};
const author = {
  "@type": "Person",
  ...personRef,
  name: founder.name,
  url: founder.site,
};

const person = {
  ...author,
  sameAs: [founder.github],
  worksFor: publisher,
};

function nodes(page: Page): object[] {
  const url = canonical(page);
  const crumbs = {
    "@type": "BreadcrumbList",
    itemListElement: breadcrumbs(page).map((c, i) => ({
      "@type": "ListItem",
      position: i + 1,
      name: c.name,
      item: origin + c.path,
    })),
  };
  const common = {
    url,
    description: page.description,
    inLanguage: "en-GB",
  };
  const { body } = page;
  switch (body.kind) {
    case "home":
      return [
        {
          "@type": "WebSite",
          "@id": origin + "/#website",
          name: "CoMinutes",
          ...common,
          publisher: orgRef,
        },
        organization,
        {
          "@type": "SoftwareApplication",
          name: "CoMinutes",
          ...common,
          applicationCategory: "BusinessApplication",
          operatingSystem: "macOS",
          license: licence,
          sameAs: [repo],
          publisher: orgRef,
        },
      ];
    case "guides":
      return [
        {
          "@type": "CollectionPage",
          name: page.title,
          ...common,
          hasPart: guides.map((g) => ({
            "@type": "Article",
            headline: g.article.heading,
            url: canonical(g.page),
          })),
        },
        crumbs,
      ];
    case "faq":
      return [
        {
          "@type": "FAQPage",
          ...common,
          mainEntity: faqs.map((f) => ({
            "@type": "Question",
            name: f.question,
            acceptedAnswer: { "@type": "Answer", text: f.answer },
          })),
        },
        crumbs,
      ];
    case "article": {
      const article = {
        "@type": body.schema,
        headline: body.article.heading,
        ...common,
        mainEntityOfPage: url,
        image: socialImage,
        datePublished: published.iso,
        dateModified: published.iso,
        author: body.article.author === "founder" ? author : publisher,
        publisher,
      };
      return page.path === "/about"
        ? [article, person, crumbs]
        : [article, crumbs];
    }
    case "legal":
      return [
        {
          "@type": "WebPage",
          name: page.title,
          ...common,
          dateModified: published.iso,
          publisher,
        },
        crumbs,
      ];
    default: {
      const unhandled: never = body;
      return unhandled;
    }
  }
}

export function structuredData(page: Page) {
  return JSON.stringify({
    "@context": "https://schema.org",
    "@graph": nodes(page),
  }).replaceAll("<", "\\u003c");
}
