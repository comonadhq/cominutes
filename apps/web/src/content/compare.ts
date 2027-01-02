import { architecture, formal, licence, repo } from "../links";
import { callout, p, section, table, ul, type Article } from "./blocks";

export const compare: Article = {
  eyebrow: "Comparison",
  heading: "Local-first vs cloud AI voice recorders",
  lead: "A cloud AI recorder sends audio to a vendor's servers for transcription and storage. A local-first recorder keeps the main copy on your own devices and processes it there by default. Each approach moves cost, effort and risk to a different place.",
  author: "company",
  sections: [
    section(
      "At a glance",
      p(
        "This compares two designs, not two brands. Individual products vary, so check the one you're considering. CoMinutes is our example of the local-first side, and it's still pre-release.",
      ),
      table(
        "Local-first and cloud AI recorders compared",
        ["Area", "Local-first, open source", "Cloud AI recorder"],
        [
          "Storage",
          "Main copy on your devices",
          "Main copy usually on the vendor's servers",
        ],
        [
          "Transcription and AI",
          "Runs on your hardware by default",
          "Runs on the vendor's infrastructure",
        ],
        [
          "Export",
          "Files and database are already on your disk",
          "Through the vendor's export tools or API",
        ],
        [
          "Verification",
          "Read the source and watch network traffic",
          "Policies, contracts and third-party audits",
        ],
        [
          "Hardware life",
          "Depends on maintained open software",
          "Depends on the vendor's service",
        ],
        [
          "Setup effort",
          "Higher. You manage models and backups",
          "Lower. Sign in and record",
        ],
        ["Typical cost", "Your own hardware and power", "Often a subscription"],
      ),
    ),
    section(
      "Storage",
      p(
        "In a local-first design, the authoritative copy sits on a device you own. CoMinutes keeps metadata and transcripts in SQLite and stores audio as files named by their SHA-256 digest.",
      ),
      p(
        "Cloud services usually keep the main copy in their data centres. That makes access from any browser easy. It also means the vendor's security controls protect your archive.",
      ),
      p(
        "Local storage shifts that duty to you. Turn on FileVault and keep a backup. A lost laptop without a backup is a lost archive.",
      ),
    ),
    section(
      "Transcription and AI routing",
      p(
        "Local models such as whisper.cpp transcribe on your Mac without a network connection. Speed and quality depend on your hardware and the model you pick.",
      ),
      p(
        "Cloud services can run larger models and don't drain your battery. In exchange, your audio travels to their servers and often to their subprocessors.",
      ),
      p(
        `CoMinutes lets you choose per recording, separately for audio and text. Both default to local. If you opt in to a cloud provider, you supply your own key. The [policy rules](${repo}/blob/main/docs/adr/0007-inference-policy-and-visibility-separation.md) are public.`,
      ),
    ),
    section(
      "Export and lock-in",
      p(
        "With local files, leaving is mostly copying a folder. CoMinutes records in Ogg Opus, an open format. Its command-line tool can export the whole vault.",
      ),
      p(
        "Many cloud services offer exports too. Check what's included, which formats you get and how long a download link lasts. Try an export early, while the archive is small.",
      ),
    ),
    section(
      "Verification",
      p(
        `Open source lets anyone read the code. You can inspect the [CoMinutes repository](${repo}), its [architecture](${architecture}) and its [formal models](${formal}). You can also watch its traffic with a firewall.`,
      ),
      p(
        "Most people won't read source code. The value is that someone independent can. Open code also isn't automatically secure, and it still needs review and updates.",
      ),
      p(
        "Closed services rely on published policies, data processing agreements and audits such as SOC 2 or ISO 27001. Those carry weight in procurement. Small open-source projects rarely offer them.",
      ),
    ),
    section(
      "Hardware longevity",
      p(
        "A recorder tied to one service lasts as long as that service supports it. Price changes, retired features or a shutdown can strand working hardware.",
      ),
      p(
        "Open clients can extend that life. For example, [plaud-link pulls audio from a Plaud Note](/guides/plaud-note-local-import) over local Bluetooth. Support is narrow, though. Only one model is verified, and a firmware update could break it.",
      ),
    ),
    section(
      "Which one fits you?",
      p("**A cloud recorder may suit you better if:**"),
      ul(
        "you want it working in minutes with nothing to maintain",
        "your team shares notes in a browser all day",
        "procurement requires vendor certifications and a signed DPA",
      ),
      p("**A local-first recorder may suit you better if:**"),
      ul(
        "your conversations are sensitive and you'd rather not upload them",
        "you want to inspect how the software behaves",
        "you're comfortable managing your own backups",
      ),
      callout(
        "accent",
        "Our bias",
        `We build CoMinutes, so we have a stake in this. You can check our side in the [source code](${repo}), published under [AGPL-3.0](${licence}). Common questions are answered in the [FAQ](/faq).`,
      ),
    ),
  ],
};
