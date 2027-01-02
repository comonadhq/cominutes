import { CoMinutesLogo } from "@cominutes/ui";
import { useRef, useState } from "react";
import { Assistant } from "./Assistant";
import { Doors } from "./Doors";
import { Hub } from "./Hub";
import { Icon } from "./Icon";
import { ImportDemo } from "./ImportDemo";
import { architecture, formal, licence, repo } from "./links";
import type { Posting } from "./meeting";
import { People } from "./People";
import { Models, Privacy, type Model } from "./Privacy";
import { Recorder } from "./Recorder";
import { Ambient } from "./Scenes";
import { JoinButton, Shell } from "./Shell";
import { StatusRow } from "./Status";
import { Workspace } from "./Workspace";

const proofs = [
  ["GitHub source", repo, "github"],
  ["AGPL-3.0 licence", licence, "note"],
  ["TLA+ formal models", formal, "shield"],
  ["Architecture docs", architecture, "book"],
] as const;

export type HomeData = {
  index: readonly Posting[];
  models: readonly Model[];
};

export function App({ index, models }: HomeData) {
  const play = useRef<() => void>(null);
  const [cloud, setCloud] = useState(false);
  const [isPlaying, setPlaying] = useState(false);
  const policy = { cloud, onToggle: () => setCloud(!cloud) };
  return (
    <Shell path="/">
      {(open) => (
        <>
          <div className="intro" data-pointer>
            <Ambient isPlaying={isPlaying} />
            <div className="hero wrap" data-clear>
              <button className="eyebrow" aria-haspopup="dialog" onClick={open}>
                <Icon name="shield" size={15} />
                Coming soon for Mac · Join the waitlist
                <Icon name="arrow" size={14} />
              </button>
              <h1>
                Your meetings stay <br />
                on your devices.
              </h1>
              <p>
                Record on Mac or pull straight off your Plaud Note over local
                Bluetooth. Search transcripts, trace every decision back to the
                audio, and run AI locally by default.
              </p>
              <div className="actions flex items-center justify-center gap-3">
                <JoinButton open={open} />
                <a href="#workspace" onClick={() => play.current?.()}>
                  <Icon name="play" size={16} />
                  Try live demo
                </a>
                <a href={repo} className="source">
                  <Icon name="github" size={16} />
                  View source
                </a>
              </div>
              <p className="micro">
                Open source (AGPL-3.0). 0 bytes uploaded by default.
              </p>
            </div>
            <section className="wrap frame" aria-labelledby="demo-title">
              <h2 id="demo-title" className="sr-only">
                Interactive demo
              </h2>
              <StatusRow release="first">
                Interactive demo with a sample meeting
              </StatusRow>
              <Workspace
                ref={play}
                index={index}
                onPlaying={setPlaying}
                {...policy}
              />
            </section>
          </div>
          <div className="wrap">
            <p className="disclaimer">
              Try the Mac workspace with a sample meeting. Playback, search and
              notes stay in this tab.
            </p>
            <section className="chapter" id="capture">
              <h2>Separate mic and system audio, saved every two seconds.</h2>
              <p>
                CoMinutes records your microphone and your Mac’s audio on
                separate tracks. It writes them to disk every two seconds, so a
                crash costs you very little. The files use Ogg Opus, an open
                format, at 48 kHz.
              </p>
              <Recorder />
              <p className="footnote">
                This preview only captures the sample slide. Hiding the recorder
                from screen sharing will depend on the capture app.
              </p>
            </section>
            <section className="chapter" id="privacy">
              <h2>Local AI by default. Cloud only when you choose.</h2>
              <p>
                Transcription and notes run on your Mac with engines such as
                Whisper, Ollama or MLX. If you want a cloud model, opt in for
                that recording and bring your own key. Audio and text are
                separate choices.
              </p>
              <Privacy {...policy} />
            </section>
            <section className="chapter" id="devices">
              <h2>Keep your Plaud Note. Ditch the cloud.</h2>
              <p>
                Pull new recordings over local Bluetooth or import a Plaud
                export ZIP. Only the Plaud Note (NB-100) is verified so far, and
                first-time setup contacts your Plaud account once.{" "}
                <a
                  className="inline-link"
                  href="/guides/plaud-note-local-import"
                >
                  Read the import guide
                </a>
                .
              </p>
              <div className="pair">
                <ImportDemo />
                <Hub />
              </div>
              <p className="footnote">
                CoMinutes is independent and isn’t affiliated with Plaud.
              </p>
            </section>
            <section className="chapter" id="safety">
              <h2>Safety rules you can actually check.</h2>
              <p>
                We wrote the rules for privacy, device handover and background
                work as formal models. A model checker tries every reachable
                state within set limits. You can read each model and run the
                same checks.
              </p>
              <Models models={models} />
            </section>
            <section className="chapter" id="assistant">
              <h2>You decide what gets shared.</h2>
              <p>
                These two features are planned for after the first release.
                Review an assistant’s request before anything is sent, or erase
                a speaker’s voiceprints on every synced device.
              </p>
              <div className="pair">
                <Assistant />
                <People />
              </div>
            </section>
            <section className="chapter" id="developers">
              <h2>One vault, one contract.</h2>
              <p>
                Every way into your vault goes through the same set of rules.
                Follow one transcript search from the desktop app to the command
                line and the planned web and assistant interfaces.
              </p>
              <Doors />
            </section>
            <section className="verify" aria-labelledby="verify-title">
              <h2 id="verify-title">Verify it yourself</h2>
              <ul>
                {proofs.map(([name, href, icon]) => (
                  <li key={href}>
                    <a href={href}>
                      <Icon name={icon} />
                      {name}
                      <Icon name="external" size={14} />
                    </a>
                  </li>
                ))}
              </ul>
            </section>
            <section className="closing text-center">
              <CoMinutesLogo size={52} />
              <h2>Own your meeting history.</h2>
              <p>
                Your vault is a SQLite database with full-text search and audio
                files on your own disk. Recording, Plaud import and the
                command-line tool are already in the public repository. The
                packaged Mac app is next.
              </p>
              <JoinButton open={open} />
              <p className="more">
                <a className="inline-link" href="/guides">
                  Browse the guides
                </a>
                <a className="inline-link" href="/faq">
                  Read the FAQ
                </a>
                <a className="inline-link" href="/about">
                  Why we built it
                </a>
              </p>
            </section>
          </div>
        </>
      )}
    </Shell>
  );
}
