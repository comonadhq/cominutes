import { origin, plaudLink, published, repo } from "../../links";

export const dynamic = "force-static";

const llms = `# CoMinutes

> CoMinutes is an open-source, local-first meeting recorder for Mac, built by Comonad Limited and licensed under GNU AGPL-3.0. It records meetings, transcribes them locally by default and keeps recordings and transcripts in a vault on the owner's devices.

Status as of ${published.label}: pre-release. There is no packaged Mac download yet. Visitors can join a waitlist on the homepage. Core capture, Plaud Bluetooth and ZIP import, the SQLite vault, the command-line tool and the hub packages are merged in the public repository. The packaged Mac release, mobile apps, voiceprints and remote MCP access are in progress.

## Architecture

- Capture: separate microphone and system audio tracks in Ogg Opus, flushed to disk every two seconds.
- Storage: SQLite with FTS5 full-text search. Audio is stored as content-addressed files named by SHA-256 digest.
- Inference: local by default (LocalOnly), so 0 bytes are uploaded. The owner can opt in to a cloud provider per recording, separately for audio and text, with their own API key.
- Notes: decisions and action items cite the moment in the audio they came from.
- Access: every interface goes through one shared contract (CapabilityContract).
- Verification: TLA+ models for hub handover, worker fencing and the local-only barrier, checked with TLC.

## plaud-link

- [vahaah/plaud-link](${plaudLink}): an independent, MIT-licensed interoperability project by Alex Vakhitov, maintained separately from Comonad Limited. CoMinutes uses it to pull recordings from a Plaud Note over local Bluetooth.
- Only the Plaud Note (NB-100) is verified. Note Pro, NotePin and NotePin S are not yet signed off.
- One-time key setup on ProtocolV20 firmware contacts the owner's Plaud account. Later transfers happen over local Bluetooth.
- CoMinutes and Comonad Limited are not affiliated with, endorsed by, or sponsored by Plaud.

## Pages

- [Home](${origin}/): product overview, interactive demo and Mac waitlist.
- [Guides](${origin}/guides): index of guides and articles.
- [Use a Plaud Note locally on Mac](${origin}/guides/plaud-note-local-import): exporting from Plaud Web and pulling recordings over local Bluetooth.
- [Plaud cybersecurity incident, December 2026](${origin}/guides/plaud-incident-december-2026): sourced timeline and what it means for meeting recordings.
- [Why I built CoMinutes](${origin}/about): founder story by Alex Vakhitov.
- [FAQ](${origin}/faq): Mac support, licence, transcription, privacy and the waitlist.
- [Local-first vs cloud AI voice recorders](${origin}/compare/local-first-vs-cloud-recorders): comparison of storage, AI routing, export and hardware reuse.

## Source

- [Repository](${repo})
- [Licence (AGPL-3.0)](${repo}/blob/main/LICENSE)
- [Architecture](${repo}/blob/main/docs/architecture.md)
- [Formal models](${repo}/tree/main/formal)
- [Decision records](${repo}/tree/main/docs/adr)

## Optional

- [Privacy policy](${origin}/privacy)
- [Terms of use](${origin}/terms)
`;

export function GET() {
  return new Response(llms, {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}
