import { plaudLink, repo, warranty } from "../links";
import {
  callout,
  code,
  h3,
  independenceNotice,
  notice,
  ol,
  p,
  section,
  table,
  ul,
  type Article,
} from "./blocks";

const plaudPrivacy = "privacy@plaud.ai";

export const plaudImport: Article = {
  eyebrow: "Guide",
  heading:
    "Keep your Plaud Note, skip the cloud: pulling recordings locally with plaud-link",
  lead: "There are two ways to bring Plaud Note recordings onto your Mac. Export your existing library from Plaud Web as a ZIP. Then pull new recordings straight off the device over local Bluetooth with plaud-link.",
  author: "founder",
  sections: [
    section(
      "Which route do you need?",
      p(
        "Most people need both routes, one after the other. Older recordings usually live in your Plaud account. New ones sit on the recorder until something collects them.",
      ),
      table(
        "Two ways to move Plaud recordings to a Mac",
        ["Aspect", "Plaud export ZIP", "Local Bluetooth transfer"],
        [
          "Best for",
          "Recordings already in your Plaud account",
          "New recordings still on the device",
        ],
        [
          "Tool",
          "Plaud Web at web.plaud.ai",
          "plaud-link, an independent open-source client",
        ],
        [
          "What you get",
          "Audio, transcripts and AI summaries",
          "Verified Ogg Opus audio and a local receipt",
        ],
        [
          "Hardware",
          "Any Plaud recorder in your account",
          "Plaud Note (NB-100) verified so far",
        ],
        [
          "Account needed",
          "Yes, with two-factor authentication",
          "Yes, once, for key setup",
        ],
      ),
      callout(
        "amber",
        "Collect new recordings first",
        "As of 2 January 2027, [Plaud's trust page](https://www.plaud.ai/pages/trust) says recordings are deleted from the device once the app transfers them to your phone. To copy a recording from the device, pull it first.",
      ),
      independenceNotice,
    ),
    section(
      "Export your library from Plaud Web",
      p(
        "Plaud offers a bulk export for data already in your account. These steps reflect Plaud Web as of 2 January 2027. Menu names can change.",
      ),
      ol(
        "Sign in at [web.plaud.ai](https://web.plaud.ai).",
        "Open **Preferences → Privacy & Security** and turn on two-factor authentication.",
        "Go to **Export data** and request a bulk export.",
        "Confirm the request with the 6-digit code from your two-factor setup.",
        "Download the `.zip` file within 24 hours. The link expires after that.",
      ),
      h3("What's inside the ZIP"),
      p(
        "The archive is organised into one folder per workspace. Each folder holds audio, transcripts and AI summaries. Some account metadata and Agent metadata isn't included.",
      ),
      h3("If you're in the UK or EU"),
      p(
        `You can also make a formal request under UK or EU GDPR. Article 15 covers access to your data. Article 20 covers portability in a structured, machine-readable format. Write to [${plaudPrivacy}](mailto:${plaudPrivacy}) or use [Plaud's privacy request portal](https://app.prighter.com/portal/plaud).`,
      ),
      callout(
        "green",
        "Check before you delete",
        "Open the archive and play a few recordings. Import it and confirm the count looks right. Keep a second copy somewhere safe before you delete anything from your account.",
      ),
    ),
    section(
      "Import the ZIP into CoMinutes",
      p(
        "The CoMinutes importer reads a single `.zip`, a folder of multi-part ZIP files or an extracted folder. It rejects unsafe archive paths before writing anything.",
      ),
      ul(
        "Split audio parts are joined back into one recording.",
        "Timestamped transcripts go into the local SQLite search index.",
        "Existing AI summaries are kept alongside each recording.",
      ),
      p(
        `The importer is merged in the [CoMinutes source](${repo}/tree/main/apps/desktop/src/plaud). The packaged Mac app is still pre-release. You can [join the waitlist](/) for the first Mac release.`,
      ),
    ),
    section(
      "Why local Bluetooth and not USB",
      p(
        "USB file access isn't available on Plaud Note firmware V2.1 and later. So plaud-link talks to the recorder over Bluetooth Low Energy, usually shortened to BLE.",
      ),
      p(
        `[vahaah/plaud-link](${plaudLink}) is an independent, MIT-licensed project by Alex Vakhitov. It has a Rust core, a command-line tool called \`plaud-cli\` and a WebAssembly package. On current Note firmware it speaks the protocol the project calls \`ProtocolV20\`.`,
      ),
      table(
        "plaud-link hardware support as of 2 January 2027",
        ["Model", "Status"],
        ["Plaud Note (NB-100)", "Verified live on macOS"],
        ["Note Pro", "Not yet signed off"],
        ["NotePin", "Not yet signed off"],
        ["NotePin S", "Not yet signed off"],
      ),
      notice(warranty),
    ),
    section(
      "Pull recordings with plaud-link",
      h3("1. Install plaud-cli"),
      p(
        `Download a prebuilt binary from [plaud-link releases](${plaudLink}/releases/latest), or build it with Rust.`,
      ),
      code(
        "git clone https://github.com/vahaah/plaud-link.git",
        "cd plaud-link",
        "cargo install --path crates/plaud-cli",
      ),
      p(
        "Allow Bluetooth for your terminal in **System Settings → Privacy & Security → Bluetooth**.",
      ),
      h3("2. Free the recorder from your phone"),
      p(
        "A recorder connected to an iPhone usually stops advertising to your Mac. Turn Bluetooth off in the iPhone **Settings** app. Control Centre can leave BLE devices connected. Then wake the recorder.",
      ),
      h3("3. Find the device"),
      code(
        "plaud-cli scan",
        "plaud-cli probe",
        'export PLAUD_DEV="<device-id>"',
      ),
      p(
        "`probe` reports the model and protocol without pairing or touching any recordings. Copy the `id` value into `PLAUD_DEV`.",
      ),
      h3("4. Set up your keys once"),
      callout(
        "accent",
        "Key setup contacts your Plaud account",
        "On ProtocolV20, the one-time key setup fetches your device keys from your own Plaud account. After that, transfers happen over local Bluetooth.",
      ),
      p(
        `\`bootstrap-keys\` reads your Plaud Web session token from standard input. The [plaud-link README](${plaudLink}#one-time-protocolv20-key-setup) explains where to find it. Treat that token like a password and never share it.`,
      ),
      code('pbpaste | plaud-cli bootstrap-keys --device "$PLAUD_DEV"'),
      p(
        "The tool talks only to `*.plaud.ai` hosts over HTTPS during this step. It stores the keys in your macOS Keychain and prints `provisioned` when it's done.",
      ),
      h3("5. List and pull"),
      code(
        'plaud-cli list --device "$PLAUD_DEV"',
        'plaud-cli pull --device "$PLAUD_DEV" --session <session> --out meeting.ogg',
      ),
      p(
        "If Bluetooth drops, run the same command again. The transfer resumes where it stopped. Prefer menus? Run `plaud-cli` on its own for an interactive terminal view.",
      ),
    ),
    section(
      "What a pull writes and what it leaves alone",
      p(
        "A finished pull writes two files. One is an Ogg Opus audio file, checked for valid structure and checksums. The other is a small receipt stored next to it.",
      ),
      code(
        "device=<device-id>",
        "session=<session>",
        "raw_len=<listed size>",
        "sha256=<hex digest of the Ogg file>",
      ),
      p(
        "The receipt holds no keys and no audio. Pulling never deletes anything, so the recording stays on the device.",
      ),
      p(
        "Deleting is a separate command. It needs your explicit confirmation, a verified backup and a matching receipt. The device, session, size and SHA-256 digest must all agree.",
      ),
      code(
        'plaud-cli delete --device "$PLAUD_DEV" --session <session> --yes --ogg meeting.ogg',
      ),
      p(
        `These rules are written down in the [plaud-link invariants](${plaudLink}/blob/main/docs/adr/0001-invariants.md) and covered by tests.`,
      ),
    ),
    section(
      "How CoMinutes uses plaud-link",
      p(
        `CoMinutes drives the same tool from its Mac app. It checks the Ogg Opus file again and stores it in your local vault. From there you can transcribe it locally and search it. The [decision record](${repo}/blob/main/docs/adr/0001-plaud-oss-module.md) explains why the two projects stay separate.`,
      ),
      p(
        "If you build from source today, the command-line tool can import a pulled file.",
      ),
      code('cominutes import plaud meeting.ogg --title "Weekly sync"'),
      p(
        "Want the background? Read [why CoMinutes exists](/about) or see [how local-first and cloud recorders compare](/compare/local-first-vs-cloud-recorders).",
      ),
    ),
  ],
};
