import { company, licence, mailto, office, plaudLink, repo } from "../links";
import {
  callout,
  h3,
  independenceNotice,
  p,
  section,
  table,
  ul,
  type Article,
} from "./blocks";

export const privacy: Article = {
  eyebrow: "Legal",
  heading: "Privacy policy",
  lead: "This policy explains what personal data we handle when you visit cominutes.com or join the waitlist. We collect very little, we don't sell it and we don't use advertising trackers.",
  author: "company",
  sections: [
    section(
      "Who we are",
      p(
        `${company.name} is the data controller for this website. We're registered in England and Wales under company number ${company.number}. Our registered office is ${office}. Our ICO registration number is ${company.ico}.`,
      ),
      p(
        `For any privacy question or request, email ${mailto} or write to us at the address above.`,
      ),
    ),
    section(
      "What this policy covers",
      p(
        "This policy covers the cominutes.com website and the Mac waitlist. The interactive demos on the homepage use a sample meeting. They run in your browser and don't access your microphone.",
      ),
      p(
        "The CoMinutes software stores recordings and transcripts on your own devices. We don't receive them. If you choose to connect the software to a third-party AI provider, that provider's own terms and privacy policy apply.",
      ),
    ),
    section(
      "What we collect and why",
      table(
        "Personal data, purposes, lawful bases and retention",
        ["Data", "Purpose", "Lawful basis", "How long we keep it"],
        [
          "Email address and subscription status for the waitlist",
          "To email you about the first Mac release",
          "Consent, Article 6(1)(a) UK GDPR",
          "Until you unsubscribe, or 6 months after the launch email, whichever is sooner",
        ],
        [
          "Cookieless, aggregate usage statistics",
          "To understand how the site is used and improve it",
          "Legitimate interests, Article 6(1)(f) UK GDPR",
          "Raw IP address and user agent are discarded straight away. Aggregate statistics are kept while we use the service",
        ],
        [
          "Server logs, such as IP address, browser and requested page",
          "To deliver the site, keep it secure and prevent abuse",
          "Legitimate interests, Article 6(1)(f) UK GDPR",
          "For the limited period set by our hosting provider, normally no more than 30 days",
        ],
        [
          "Emails you send us",
          "To reply and handle your request",
          "Legitimate interests, or legal obligation for data rights requests",
          "Up to 2 years after the conversation ends",
        ],
      ),
      p(
        "Our legitimate interests are running a secure website, understanding its audience in aggregate and answering people who contact us. We don't use your data for automated decisions with legal or similarly significant effects.",
      ),
    ),
    section(
      "Analytics",
      p(
        "We use Plausible Analytics, a cookieless service operated by Plausible Insights OÜ in Estonia. Data is processed and stored in the EU on Hetzner servers in Falkenstein, Germany. Transfers to the EU are covered by UK adequacy regulations.",
      ),
      p(
        "Plausible briefly processes your IP address and user agent to compute a daily hash. It then discards the raw values. The hash changes every day, so visits can't be linked across days or across sites.",
      ),
      p(
        "We see aggregate figures such as page views, referrers, country, device type, clicks on outbound links and file downloads. Analytics requests pass through our own domain. You can read [Plausible's data policy](https://plausible.io/data-policy).",
      ),
      { kind: "analytics-choice" },
    ),
    section(
      "Cookies and browser storage",
      p(
        "We don't set non-essential cookies or use tracking storage. That's why there's no cookie banner under regulation 6 of the Privacy and Electronic Communications Regulations (PECR).",
      ),
      p(
        "If you switch between light and dark themes, your browser saves that choice in local storage. If you opt out of analytics, that choice is saved the same way. Both stay on your device and only remember a preference you set.",
      ),
    ),
    section(
      "Who processes data for us",
      ul(
        "**Vercel Inc.** hosts this website and runs the waitlist form.",
        "**Resend** (Plus Five Five, Inc.) stores waitlist addresses and delivers waitlist email.",
        "**Plausible Insights OÜ** provides aggregate analytics.",
      ),
      p(
        "These providers act on our instructions. We may also disclose data if the law requires it.",
      ),
    ),
    section(
      "International transfers",
      p(
        "Vercel and Resend are based in the United States, so your data may be processed there. We rely on the safeguards in their data processing terms. These are the UK Extension to the EU-U.S. Data Privacy Framework where the provider is certified. Otherwise they're the EU Standard Contractual Clauses with the UK Addendum.",
      ),
      p(`Email ${mailto} if you'd like more detail about these safeguards.`),
    ),
    section(
      "Your rights",
      p("Under UK GDPR you have the right to:"),
      ul(
        "access the personal data we hold about you",
        "have inaccurate data corrected",
        "have your data erased",
        "restrict how we use your data",
        "object to processing based on legitimate interests",
        "receive data you gave us in a portable format",
        "withdraw consent at any time, without affecting earlier processing",
      ),
      p(
        `To use any of these rights, email ${mailto}. It's free in most cases. We'll reply within one month, unless the law allows longer for complex requests.`,
      ),
    ),
    section(
      "Complaints",
      h3("Complain to us"),
      p(
        `If you're unhappy with how we've handled your data, email ${mailto} with "Data protection complaint" in the subject. You can also write to our registered office.`,
      ),
      callout(
        "accent",
        "We'll acknowledge your complaint within 30 days",
        "This follows the Data (Use and Access) Act 2025. We'll look into it and tell you the outcome without undue delay.",
      ),
      h3("Complain to the ICO"),
      p(
        "You also have the right to complain to the ICO, the UK data protection regulator. Visit [ico.org.uk](https://ico.org.uk) for details.",
      ),
    ),
    section(
      "Changes to this policy",
      p(
        "We'll post any update here and change the date at the top. If a change affects how we use your waitlist email, we'll ask for your consent again where the law requires it.",
      ),
    ),
  ],
};

export const terms: Article = {
  eyebrow: "Legal",
  heading: "Terms of use",
  lead: "These terms apply when you use the cominutes.com website. The CoMinutes software has its own open-source licence, which these terms don't replace or restrict.",
  author: "company",
  sections: [
    section(
      "About us",
      p(
        `cominutes.com is operated by ${company.name}, registered in England and Wales under company number ${company.number}. Our registered office is ${office}. Our VAT number is ${company.vat}. You can contact us at ${mailto}.`,
      ),
      p(
        "By using this website you accept these terms. If you don't agree, please don't use the site.",
      ),
    ),
    section(
      "The software licence is separate",
      callout(
        "green",
        "Two different sets of rules",
        "These terms cover the website only. The GNU Affero General Public License v3.0 covers the CoMinutes software.",
      ),
      p(
        `The CoMinutes software is licensed under the [GNU AGPL-3.0](${licence}). Your rights to run, study, modify and share the software come from that licence. Nothing in these terms limits them. If the two ever conflict over the software, the AGPL-3.0 wins.`,
      ),
      p(
        `The [Corresponding Source is on GitHub](${repo}). That includes the source for this website, offered under section 13 of the AGPL-3.0.`,
      ),
      p(
        `[vahaah/plaud-link](${plaudLink}) is a separate project under the MIT licence. Its own licence applies to it.`,
      ),
    ),
    section(
      "Using this website",
      p("You may use this website for lawful purposes. Please don't:"),
      ul(
        "try to gain unauthorised access to the site or its systems",
        "disrupt the site or overload it with automated traffic",
        "submit someone else's email address without their permission",
        "introduce malicious code",
      ),
    ),
    section(
      "Pre-release information and demos",
      p(
        "CoMinutes is pre-release software. The website describes features in development and plans that may change. The demos are simulations with sample data. Joining the waitlist is free and doesn't create a purchase or guarantee a release date.",
      ),
    ),
    section(
      "Guides and third-party content",
      p(
        "Our guides are general information. We try to keep them accurate on the date shown, but tools and services change. Check the original sources before you rely on them, and back up your data first.",
      ),
      p(
        "Links to other websites are for convenience. We don't control those sites and aren't responsible for their content.",
      ),
      independenceNotice,
    ),
    section(
      "Intellectual property",
      p(
        "Code published in our repository is covered by its open-source licence. The CoMinutes name and logo identify our product. The AGPL-3.0 doesn't grant trade mark rights. Other names mentioned here belong to their owners.",
      ),
    ),
    section(
      "Our responsibility to you",
      p(
        "Nothing in these terms excludes or limits our liability where it would be unlawful to do so. That includes liability for death or personal injury caused by negligence, for fraud or fraudulent misrepresentation, and for anything else that the Unfair Contract Terms Act 1977 doesn't allow us to exclude.",
      ),
      h3("If you're a consumer"),
      p(
        "Nothing in these terms affects your legal rights under the Consumer Rights Act 2015. We provide the website with reasonable care and skill. We aren't liable for losses that weren't foreseeable when you used it.",
      ),
      h3("If you're a business"),
      p(
        "So far as the law allows, we aren't liable for loss of profit, revenue, business or anticipated savings arising from your use of this free website.",
      ),
      p(
        "Liability relating to the CoMinutes software itself is governed by the AGPL-3.0.",
      ),
    ),
    section(
      "Privacy",
      p("Our [privacy policy](/privacy) explains how we handle personal data."),
    ),
    section(
      "Changes",
      p(
        "We may update these terms or change the website. The date at the top shows the latest version. We may suspend access if someone misuses the site.",
      ),
    ),
    section(
      "Governing law",
      p(
        "These terms are governed by the laws of England and Wales, and its courts have jurisdiction. If you're a consumer living in Scotland or Northern Ireland, you can also bring proceedings in your local courts. Consumers elsewhere keep any mandatory protections of the country where they live.",
      ),
    ),
  ],
};
