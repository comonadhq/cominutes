import { architecture, formal, licence, plaudLink, repo } from "../links";
import {
  callout,
  h3,
  independenceNotice,
  ol,
  p,
  section,
  table,
  ul,
  type Article,
} from "./blocks";

const noticeUrl = "https://security.plaud.ai/notice";
const verge =
  "https://www.theverge.com/tech/1064085/plaud-data-breach-december-2026-ai-recorder";
const nineToFive =
  "https://9to5mac.com/2027/01/01/plaud-discloses-data-breach-says-recordings-transcriptions-and-ai-summaries-were-accessed/";
const trust = "https://www.plaud.ai/pages/trust";
const snapshot =
  "https://web.archive.org/web/20261213061619/https://www.plaud.ai/pages/trust";
const portal = "https://trust.plaud.ai/";
const dpa = "https://www.plaud.ai/pages/data-processing-addendum";

export const plaudIncident: Article = {
  eyebrow: "Analysis",
  heading:
    "Why a trust page isn't security: lessons from the 31 Dec Plaud incident",
  lead: "On 31 December 2026, Plaud disclosed a cybersecurity incident. It said an unauthorised actor accessed certain recordings, transcriptions and AI summaries. This page sets out the sourced facts as of 2 January 2027, then my own view on what to check in any recorder.",
  author: "founder",
  sections: [
    section(
      "The short version",
      ul(
        `As of 2 January 2027, [Plaud's notice](${noticeUrl}) says it discovered potential unauthorised activity in part of its AWS cloud storage on 15 December 2026.`,
        "As of 2 January 2027, the same notice says certain recordings, transcriptions and AI summaries from a subset of customers were accessed.",
        "As of 2 January 2027, Plaud says its devices remain secure and that it has no evidence of misuse.",
        `[The Verge reported](${verge}) on 1 January 2027 that the number of affected customers and files was unknown.`,
      ),
      callout(
        "accent",
        "How to read this page",
        "The opening sections report sourced facts with dates and links. My opinion about architecture comes later and is labelled as opinion.",
      ),
      independenceNotice,
    ),
    section(
      "What Plaud disclosed",
      p(
        `Everything in this section comes from [Plaud's official notice](${noticeUrl}), last updated 31 December 2026 and read on 2 January 2027.`,
      ),
      h3("15 December 2026"),
      p(
        'Plaud says it discovered "potential unauthorized activity in a limited portion of our AWS cloud storage". It says it shut down the access, notified law enforcement and hired independent cybersecurity experts. According to the notice, those experts confirmed the unauthorised access had been remediated.',
      ),
      h3("31 December 2026"),
      p(
        "Plaud says it determined on this date that certain files from a subset of customer workspaces were affected. It published its notice that day.",
      ),
      ul(
        "**Data involved.** Certain recordings, transcriptions and AI summaries were accessed by an unauthorised actor. Plaud says the information affected varies by person.",
        "**Devices.** Plaud says its devices remain secure and its global operations continued without disruption.",
        "**Misuse.** Plaud says it has no evidence to date that the affected data was misused.",
        "**Remedy offered.** Plaud is giving affected workspaces 90 days of membership at no cost.",
        "**Timing.** Plaud says reviewing which customers were affected took time.",
      ),
      p(
        `[9to5Mac reported](${nineToFive}) on 1 January 2027 that Plaud was emailing both affected and unaffected customers.`,
      ),
    ),
    section(
      "What hadn't been disclosed",
      p(
        `On 1 January 2027, [The Verge](${verge}) noted several open questions. It said the public didn't know:`,
      ),
      ul(
        "how many customers or files were affected",
        "how long the access lasted before Plaud noticed on 15 December",
        "what might have been done with the files",
      ),
      p(
        `[9to5Mac](${nineToFive}) reported the same day that signing in on Plaud's notice page didn't yet show which specific files were affected.`,
      ),
      p(
        `I read [the notice](${noticeUrl}) again on 2 January 2027. It refers to "AI-driven attacks" but gives no specific root cause. It says files were accessed and doesn't say whether they were copied or only viewed.`,
      ),
      p(
        "As of 2 January 2027, Plaud says it expects to show affected customers file-specific details in its app in the near future.",
      ),
    ),
    section(
      "What changed on Plaud's trust page",
      p(
        `I compared the [13 December 2026 Wayback Machine snapshot](${snapshot}) of plaud.ai/pages/trust with the [live page](${trust}) on 2 January 2027. The two versions show what changed. They don't show the exact time or the reason.`,
      ),
      table(
        "Differences on plaud.ai/pages/trust between 13 December 2026 and 2 January 2027",
        ["Item", "13 December 2026 snapshot", "Live page, 2 January 2027"],
        ["Encryption card", "Present, mentions AES-256 at rest", "Not present"],
        ["Enterprise-grade LLMs card", "Present", "Not present"],
        [
          "Page title",
          "Plaud Trust Center: Security, Privacy & Compliance",
          "Plaud Trust Center | Resources & Information",
        ],
        [
          "Meta description",
          "Mentions AES-256, SOC 2 Type II, ISO 27001 and HIPAA",
          "Doesn't mention those four terms",
        ],
      ),
      callout(
        "amber",
        "Plaud still publishes compliance information elsewhere",
        `As of 2 January 2027, Plaud maintains a separate compliance portal at [trust.plaud.ai](${portal}) that mentions SOC 2 and HIPAA. Its [Data Processing Addendum](${dpa}) also mentions SOC 2. A change to one web page doesn't tell you whether a certification has changed.`,
      ),
    ),
    section(
      "What to do if you use Plaud",
      p(
        `These steps follow the advice in [Plaud's notice](${noticeUrl}) as of 2 January 2027, plus one suggestion of mine at the end.`,
      ),
      ol(
        "Check your inbox and spam folder. Plaud says it's emailing customers in stages.",
        "If you use a Team workspace, ask your workspace administrator.",
        `Be wary of unexpected messages about the incident. Go directly to [security.plaud.ai/notice](${noticeUrl}).`,
        "Turn on two-step verification in your Plaud account settings.",
        "My suggestion: [export a copy of your recordings](/guides/plaud-note-local-import) so you hold your own archive.",
      ),
    ),
    section(
      "My view: claims you can check",
      callout(
        "accent",
        "Opinion from here on",
        "What follows is my personal view as the founder of CoMinutes, which builds a competing product. It isn't a claim about the cause of Plaud's incident or about Plaud's conduct.",
      ),
      p(
        "A trust page is a description. It's useful, and certifications involve real audits. But the page itself can be edited at any time, by any vendor, including us.",
      ),
      p(
        "I think the better question is simpler. Where do my recordings physically live, and can I check that myself? A recording that was never uploaded can't be read from someone else's storage.",
      ),
      p(
        "That doesn't make local storage risk-free. You take on backups, disk encryption and device security. I prefer that trade because I can inspect it.",
      ),
    ),
    section(
      "How CoMinutes approaches this",
      p(
        "CoMinutes is pre-release. The code below is public today, and the packaged Mac app isn't out yet.",
      ),
      table(
        "CoMinutes design choices and where to check them",
        ["Choice", "What it means", "Where to check"],
        [
          "Open source",
          "Anyone can read and audit the code under AGPL-3.0.",
          `[Source](${repo}) and [licence](${licence})`,
        ],
        [
          "Local SQLite vault",
          "Transcripts, notes and the search index live in a database on your Mac.",
          `[Architecture](${architecture})`,
        ],
        [
          "Local by default",
          "The default `LocalOnly` policy uploads 0 B. Cloud processing is opt-in.",
          `[Policy decision](${repo}/blob/main/docs/adr/0007-inference-policy-and-visibility-separation.md)`,
        ],
        [
          "Pull receipts",
          "Each Bluetooth pull records a SHA-256 digest of the saved audio.",
          `[plaud-link](${plaudLink})`,
        ],
        [
          "Formal models",
          "TLA+ models describe safety rules, and the TLC checker explores them.",
          `[formal/](${formal})`,
        ],
      ),
      p(
        "These have limits too. A SHA-256 receipt detects a changed file. It isn't a signature. TLC checks bounded models of the design, and tests cover the code. Neither proves the absence of bugs.",
      ),
      p(
        "For a wider look at the trade-offs, read [local-first vs cloud recorders](/compare/local-first-vs-cloud-recorders).",
      ),
    ),
    section(
      "Sources",
      ul(
        `[Plaud, official cybersecurity incident notice](${noticeUrl}), last updated 31 December 2026`,
        `[The Verge, report on the incident](${verge}), 1 January 2027`,
        `[9to5Mac, report on the incident](${nineToFive}), 1 January 2027`,
        `[Wayback Machine snapshot of plaud.ai/pages/trust](${snapshot}), 13 December 2026`,
        `[plaud.ai/pages/trust](${trust}), read 2 January 2027`,
        `[Plaud compliance portal](${portal}) and [Data Processing Addendum](${dpa}), read 2 January 2027`,
      ),
    ),
  ],
};
