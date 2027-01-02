import {
  architecture,
  formal,
  founder,
  licence,
  plaudLink,
  repo,
} from "../links";
import {
  callout,
  independenceNotice,
  p,
  section,
  table,
  ul,
  type Article,
} from "./blocks";

export const about: Article = {
  eyebrow: "Founder story",
  heading: "Why I built CoMinutes: local notes and lasting hardware",
  lead: "I'm Alex Vakhitov. I liked my Plaud Note and didn't want to throw it away. I wanted my meeting notes somewhere I could inspect for myself. CoMinutes grew out of those two wishes.",
  author: "founder",
  sections: [
    section(
      "A good recorder worth keeping",
      p(
        "I genuinely liked the Plaud Note. It's small, it records well and it does one job. The hardware was never my complaint.",
      ),
      p(
        "What bothered me was where the recordings ended up. Meetings hold candid conversations, half-formed plans and other people's words. I wanted those on machines I control.",
      ),
      p(
        "The easy answer was to stop using the device. That felt wasteful. A working recorder shouldn't become e-waste because its owner wants different software.",
      ),
    ),
    section(
      "Starting with the device",
      p(
        `So I started [plaud-link](${plaudLink}). It's my independent, MIT-licensed interoperability project. It pulls recordings off a Plaud Note over local Bluetooth and saves them as ordinary Ogg Opus files.`,
      ),
      p(
        "Setup is honest about its one dependency. On current firmware, a one-time key setup contacts your own Plaud account. After that, transfers happen over local Bluetooth.",
      ),
      p(
        "I also gave it a strict rule. A pull never deletes a recording from the device. Deleting takes a separate, confirmed step and a verified backup.",
      ),
      p(
        "You can follow the whole process in [the local import guide](/guides/plaud-note-local-import).",
      ),
    ),
    section(
      "A home for the notes",
      p(
        "A folder of audio files isn't much of a memory. I needed transcripts, search and notes that point back to what was said. That's CoMinutes.",
      ),
      p(
        "I didn't want to swap one black box for another. I wanted to be able to inspect three things:",
      ),
      ul(
        `**Every line of code.** CoMinutes is [public on GitHub](${repo}) under the [AGPL-3.0 licence](${licence}).`,
        `**Every network boundary.** Local processing is the default, and [the architecture](${architecture}) describes each path data can take.`,
        `**Every formal safety invariant.** The [TLA+ models](${formal}) state rules such as keeping local-only audio off cloud workers.`,
      ),
      p(
        "Cloud AI is still available if you choose it. You bring your own key and decide per recording. The point is that the choice is yours and it's visible.",
      ),
    ),
    section(
      "Two projects, kept apart",
      table(
        "How plaud-link and CoMinutes differ",
        ["Aspect", "plaud-link", "CoMinutes"],
        [
          "What it is",
          "A Bluetooth client for Plaud recorders",
          "A local-first meeting vault",
        ],
        ["Who maintains it", "Alex Vakhitov, independently", "Comonad Limited"],
        ["Licence", "MIT", "AGPL-3.0"],
        [
          "Repository",
          `[vahaah/plaud-link](${plaudLink})`,
          `[comonadhq/cominutes](${repo})`,
        ],
        [
          "Where it stops",
          "Verified audio and a receipt",
          "Transcripts, search, notes and sync",
        ],
      ),
      p(
        "Keeping them apart lets other tools reuse plaud-link. CoMinutes uses it as a dependency and doesn't copy its own code into it.",
      ),
      independenceNotice,
    ),
    section(
      "Where things stand",
      callout(
        "green",
        "Pre-release",
        "Recording, Plaud import, the SQLite vault, the command-line tool and the hub packages are merged in the public repository. The packaged Mac release is on its way.",
      ),
      p(
        "Mobile apps, voiceprints and remote access for AI assistants are still in progress. The [FAQ](/faq) has the details, and you can [join the Mac waitlist](/).",
      ),
      p(
        `You'll find more of my work at [vahaah.com](${founder.site}) and on GitHub as [@vahaah](${founder.github}).`,
      ),
    ),
  ],
};
