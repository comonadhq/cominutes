import { useEffect, useState, type ReactNode } from "react";
import { analyticsOptedOut, setAnalyticsOptOut } from "./analytics";
import { App, type HomeData } from "./App";
import { inline, slug, type Article, type Block } from "./content/blocks";
import { faqs } from "./content/faq";
import { Icon } from "./Icon";
import { company, founder, published } from "./links";
import { JoinButton, Shell, type OpenWaitlist } from "./Shell";
import { breadcrumbs, findPage, guides, type Body, type Page } from "./site";

function Text({ source }: { source: string }) {
  return inline(source).map((part, i) => {
    switch (part.kind) {
      case "text":
        return part.text;
      case "strong":
        return <strong key={i}>{part.text}</strong>;
      case "code":
        return <code key={i}>{part.text}</code>;
      case "link":
        return (
          <a key={i} href={part.href}>
            {part.text}
          </a>
        );
      default: {
        const unhandled: never = part;
        return unhandled;
      }
    }
  });
}

type Choice = "loading" | "counted" | "excluded" | "blocked";

function AnalyticsChoice() {
  const [choice, set] = useState<Choice>("loading");
  useEffect(() => set(analyticsOptedOut() ? "excluded" : "counted"), []);
  const excluded = choice === "excluded";
  function toggle() {
    if (!setAnalyticsOptOut(!excluded)) set("blocked");
    else set(excluded ? "counted" : "excluded");
  }
  return (
    <div className="instrument callout accent">
      <p aria-live="polite">
        {choice === "blocked"
          ? "Your browser blocked local storage, so we couldn’t save that choice."
          : excluded
            ? "Visits from this browser aren’t counted."
            : "Visits from this browser are counted in our aggregate analytics."}
      </p>
      <div className="controls">
        <button disabled={choice === "loading"} onClick={toggle}>
          {excluded ? "Count my visits again" : "Opt out of analytics"}
        </button>
      </div>
    </div>
  );
}

function BlockView({ block }: { block: Block }) {
  switch (block.kind) {
    case "p":
      return (
        <p>
          <Text source={block.text} />
        </p>
      );
    case "h3":
      return <h3 id={slug(block.text)}>{block.text}</h3>;
    case "list": {
      const List = block.ordered ? "ol" : "ul";
      return (
        <List>
          {block.items.map((item) => (
            <li key={item}>
              <Text source={item} />
            </li>
          ))}
        </List>
      );
    }
    case "callout":
      return (
        <div className={"instrument callout " + block.tone} role="note">
          <strong className="callout-title">{block.title}</strong>
          <p>
            <Text source={block.text} />
          </p>
        </div>
      );
    case "notice":
      return (
        <p className="notice" role="note">
          {block.text}
        </p>
      );
    case "code":
      return (
        <pre tabIndex={0}>
          <code>{block.code}</code>
        </pre>
      );
    case "table":
      return (
        <table>
          <caption>{block.caption}</caption>
          <thead>
            <tr>
              {block.head.map((h) => (
                <th key={h} scope="col">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {block.rows.map((row) => (
              <tr key={row[0]}>
                {row.map((cell, i) => (
                  <td key={i} data-label={block.head[i]}>
                    <Text source={cell} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      );
    case "analytics-choice":
      return <AnalyticsChoice />;
    default: {
      const unhandled: never = block;
      return unhandled;
    }
  }
}

function Crumbs({ page }: { page: Page }) {
  return (
    <nav className="crumbs" aria-label="Breadcrumb">
      <ol>
        {breadcrumbs(page).map((c) => (
          <li key={c.path}>
            {c.path === page.path ? (
              <span aria-current="page">{c.name}</span>
            ) : (
              <a href={c.path}>{c.name}</a>
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
}

function PageHead({
  page,
  eyebrow,
  heading,
  lead,
  children,
}: {
  page: Page;
  eyebrow: string;
  heading: string;
  lead: string;
  children?: ReactNode;
}) {
  return (
    <div className="page-head">
      <Crumbs page={page} />
      <span className="eyebrow topic">{eyebrow}</span>
      <h1>{heading}</h1>
      {children}
      <p className="lead">{lead}</p>
    </div>
  );
}

function Closing({ open }: { open: OpenWaitlist }) {
  return (
    <section className="card next">
      <div>
        <h2>Get CoMinutes when it launches on Mac.</h2>
        <p>Join the waitlist and we’ll email you once, at launch.</p>
      </div>
      <JoinButton open={open} />
    </section>
  );
}

function ArticlePage({
  page,
  article,
  open,
}: {
  page: Page;
  article: Article;
  open?: OpenWaitlist;
}) {
  const entries = article.sections.map((s) => ({ ...s, id: slug(s.heading) }));
  const contents = entries.length >= 3 && (
    <ol>
      {entries.map((s) => (
        <li key={s.id}>
          <a href={"#" + s.id}>{s.heading}</a>
        </li>
      ))}
    </ol>
  );
  return (
    <div className="wrap page">
      <article>
        <PageHead
          page={page}
          eyebrow={article.eyebrow}
          heading={article.heading}
          lead={article.lead}
        >
          <p className="byline">
            {article.author === "founder" ? (
              <a href={founder.site} rel="author">
                {founder.name}
              </a>
            ) : (
              company.name
            )}
            {" · "}
            {open ? "" : "Last updated "}
            <time dateTime={published.iso}>{published.label}</time>
          </p>
        </PageHead>
        <div className="article-body">
          {contents && (
            <details className="toc-mobile">
              <summary>On this page</summary>
              {contents}
            </details>
          )}
          <div className="prose">
            {entries.map((s) => (
              <section key={s.id}>
                <h2 id={s.id}>
                  {s.heading}
                  <a
                    className="anchor"
                    href={"#" + s.id}
                    aria-label={"Link to section: " + s.heading}
                  >
                    #
                  </a>
                </h2>
                {s.blocks.map((block, i) => (
                  <BlockView key={i} block={block} />
                ))}
              </section>
            ))}
          </div>
          {contents && (
            <nav className="toc" aria-label="On this page">
              <p>On this page</p>
              {contents}
            </nav>
          )}
        </div>
      </article>
      {open && <Closing open={open} />}
    </div>
  );
}

function GuidesPage({ page, open }: { page: Page; open: OpenWaitlist }) {
  return (
    <div className="wrap page">
      <PageHead
        page={page}
        eyebrow="Guides"
        heading="Guides to keeping your meetings local"
        lead="Practical steps for moving recordings onto your own Mac, and the thinking behind CoMinutes."
      />
      <ul className="guide-list">
        {guides.map((g) => (
          <li key={g.page.path} className="card">
            <span className="eyebrow topic">{g.article.eyebrow}</span>
            <h2>
              <a href={g.page.path}>{g.article.heading}</a>
            </h2>
            <p>{g.page.description}</p>
            <span className="read" aria-hidden="true">
              Read more <Icon name="arrow" size={15} />
            </span>
          </li>
        ))}
      </ul>
      <p className="aside-link">
        Looking for a quick answer?{" "}
        <a className="inline-link" href="/faq">
          Read the FAQ
        </a>
        .
      </p>
      <Closing open={open} />
    </div>
  );
}

function FaqPage({ page, open }: { page: Page; open: OpenWaitlist }) {
  return (
    <div className="wrap page">
      <PageHead
        page={page}
        eyebrow="FAQ"
        heading="Questions about CoMinutes"
        lead="Short answers on Mac support, licensing, privacy and Plaud import."
      />
      <div className="prose faq">
        {faqs.map((f) => (
          <section key={f.question} className="faq-item">
            <h2 id={slug(f.question)}>{f.question}</h2>
            <p>{f.answer}</p>
          </section>
        ))}
      </div>
      <p className="aside-link">
        More detail is in the{" "}
        <a className="inline-link" href="/guides/plaud-note-local-import">
          Plaud import guide
        </a>{" "}
        and the{" "}
        <a className="inline-link" href="/privacy">
          privacy policy
        </a>
        .
      </p>
      <Closing open={open} />
    </div>
  );
}

function NotFound() {
  return (
    <Shell path="/404">
      {() => (
        <div className="wrap page missing">
          <span className="eyebrow topic">404</span>
          <h1>Page not found</h1>
          <p className="lead">
            That address doesn’t match anything on this site.
          </p>
          <div className="actions flex gap-3">
            <a href="/">Back to the homepage</a>
            <a href="/guides">Browse the guides</a>
          </div>
        </div>
      )}
    </Shell>
  );
}

function PageBody({
  page,
  body,
  open,
}: {
  page: Page;
  body: Exclude<Body, { kind: "home" }>;
  open: OpenWaitlist;
}) {
  switch (body.kind) {
    case "guides":
      return <GuidesPage page={page} open={open} />;
    case "faq":
      return <FaqPage page={page} open={open} />;
    case "article":
      return <ArticlePage page={page} article={body.article} open={open} />;
    case "legal":
      return <ArticlePage page={page} article={body.article} />;
    default: {
      const unhandled: never = body;
      return unhandled;
    }
  }
}

export function Site({ path, home }: { path: string; home: HomeData }) {
  const page = findPage(path);
  if (!page) return <NotFound />;
  const { body } = page;
  if (body.kind === "home") return <App {...home} />;
  return (
    <Shell path={page.path}>
      {(open) => <PageBody page={page} body={body} open={open} />}
    </Shell>
  );
}
