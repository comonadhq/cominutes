import { CoMinutesLogo, CoMinutesWordmark } from "@cominutes/ui";
import {
  DesignTokens,
  resolvePalette,
  type ColorMode,
} from "@cominutes/ui/tokens";
import { useRef, useState, type MouseEvent } from "react";
import { Assistant } from "./Assistant";
import { Doors } from "./Doors";
import { Hub } from "./Hub";
import { Icon } from "./Icon";
import { ImportDemo } from "./ImportDemo";
import { People } from "./People";
import { Privacy, type Model } from "./Privacy";
import { Recorder } from "./Recorder";
import { Ribbon } from "./Ribbon";
import { Waitlist } from "./Waitlist";
import { Workspace } from "./Workspace";
import type { Posting } from "./meeting";

const repo = "https://github.com/comonadhq/cominutes";
const docs = repo + "/blob/main/docs/architecture.md";
function theme(mode: ColorMode) {
  const p = resolvePalette(mode);
  const dark = mode === "dark";
  return {
    colorScheme: mode,
    fontFamily: DesignTokens.typography.fontFamily.sans,
    "--mono": DesignTokens.typography.fontFamily.mono,
    "--canvas": dark ? "#09090B" : p.surface,
    "--surface": dark ? p.surface : p.canvas,
    "--panel": p.elevated,
    "--line": dark ? "#27272A" : p.border,
    "--strong": p.borderStrong,
    "--text": p.textPrimary,
    "--sub": p.textSecondary,
    "--quiet": p.textMuted,
    "--green": p.accentText.localOnly,
    "--red": p.accentText.recording,
    "--amber": p.accentText.cloudMirror,
    "--accent": p.accentText.citation,
    "--sky": p.accentText.hubMcpOnly,
    "--selected": p.interactive.activeRowBg,
    "--word": p.interactive.activeWordBg,
    "--primary": p.interactive.primaryBg,
    "--primary-fg": p.interactive.primaryFg,
    "--active": p.interactive.activeWordFg,
  };
}
const links = [
  ["Workspace", "workspace"],
  ["Recording HUD", "capture"],
  ["Plaud & Vault Hub", "devices"],
  ["Assistant & People", "assistant"],
] as const;
function Nav({ mode, toggle }: { mode: ColorMode; toggle: () => void }) {
  const [menu, show] = useState(false);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  function toggleMenu(event: MouseEvent<HTMLButtonElement>) {
    menuTriggerRef.current = event.currentTarget;
    show((open) => open === false);
  }
  return (
    <header
      onKeyDown={(e) => {
        if (menu && e.key === "Escape") {
          show(false);
          menuTriggerRef.current?.focus();
        }
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) show(false);
      }}
    >
      <nav className="wrap flex items-center">
        <a href="#top" aria-label="CoMinutes home">
          <CoMinutesWordmark size={24} />
        </a>
        <div className="links flex items-center">
          <button aria-expanded={menu} onClick={toggleMenu}>
            Product
            <Icon name="chevron" size={14} />
          </button>
          <a href="#privacy">Privacy</a>
          <a href="#developers">Developers</a>
        </div>
        <div className="nav-actions flex items-center">
          <button
            className="theme"
            aria-label={mode === "dark" ? "Use light mode" : "Use dark mode"}
            onClick={toggle}
          >
            <Icon name={mode === "dark" ? "sun" : "moon"} size={19} />
          </button>
          <a href={repo}>
            <Icon name="github" size={18} />
            GitHub
            <Icon name="external" size={14} />
          </a>
          <button
            className="mobile-menu"
            aria-label="Navigation"
            aria-expanded={menu}
            onClick={toggleMenu}
          >
            <Icon name={menu ? "close" : "menu"} size={21} />
          </button>
        </div>
        {menu && (
          <div className="dropdown" onClick={() => show(false)}>
            {links.map(([name, id]) => (
              <a key={id} href={"#" + id}>
                {name}
              </a>
            ))}
            <a className="mobile-menu" href="#privacy">
              Privacy
            </a>
            <a className="mobile-menu" href="#developers">
              Developers
            </a>
          </div>
        )}
      </nav>
    </header>
  );
}
export function App({
  index,
  models,
}: {
  index: readonly Posting[];
  models: readonly Model[];
}) {
  const modal = useRef<HTMLDialogElement>(null);
  const play = useRef<() => void>(null);
  const [mode, setMode] = useState<ColorMode>("dark");
  const [cloud, setCloud] = useState(false);
  const policy = { cloud, onToggle: () => setCloud(!cloud) };
  return (
    <div id="top" data-mode={mode} style={theme(mode)}>
      <Nav
        mode={mode}
        toggle={() => setMode(mode === "dark" ? "light" : "dark")}
      />
      <dialog
        ref={modal}
        aria-labelledby="signup-title"
        className="signup-dialog"
      >
        <Waitlist />
      </dialog>
      <main>
        <div className="intro">
          <Ribbon />
          <div className="hero wrap">
            <a className="eyebrow" href="#privacy">
              <Icon name="shield" size={15} />
              Local-first by default
              <Icon name="arrow" size={14} />
            </a>
            <h1>
              Your meetings never
              <br />
              leave your devices.
            </h1>
            <p>
              Record meetings on Mac, search transcripts and trace decisions
              back to the audio. Open source, with local AI by default.
            </p>
            <div className="actions flex items-center justify-center gap-3">
              <button
                className="primary"
                aria-haspopup="dialog"
                onClick={() => modal.current?.showModal()}
              >
                Join the waitlist <Icon name="arrow" size={16} />
              </button>
              <a href="#workspace" onClick={() => play.current?.()}>
                <Icon name="play" size={16} />
                Try live demo
              </a>
            </div>
          </div>
          <div className="wrap frame">
            <Workspace ref={play} index={index} {...policy} />
          </div>
        </div>
        <div className="wrap">
          <p className="disclaimer">
            Try the Mac workspace with a sample meeting. Playback, search and
            notes stay in this tab.
          </p>
          <section className="chapter" id="capture">
            <h2>Keep the moment in context.</h2>
            <p>
              Capture your mic and system audio on separate 48 kHz Ogg Opus
              tracks. Mac capture uses Core Audio Process Taps with a
              ScreenCaptureKit fallback and flushes every two seconds for crash
              recovery.
            </p>
            <Recorder />
            <p className="footnote">
              This HUD preview captures the sample slide only. On Mac, hiding
              the HUD from screen sharing depends on the capture app.
            </p>
          </section>
          <section className="chapter" id="privacy">
            <h2>Three choices. Local by default.</h2>
            <p>
              Run Whisper, sherpa-onnx, Ollama or MLX locally without Python.
              For cloud inference, choose what to share and bring your own key
              for OpenAI, Anthropic, xAI, Google, OpenRouter or Vercel AI
              Gateway.
            </p>
            <Privacy {...policy} models={models} />
          </section>
          <section className="chapter" id="devices">
            <h2>One vault on your devices.</h2>
            <p>
              The first Mac release focuses on recording, Plaud import and
              searchable Minutes. Preview how the planned Vault Hub will handle
              handovers and lost devices.
            </p>
            <div className="pair">
              <ImportDemo />
              <Hub />
            </div>
          </section>
          <section className="chapter" id="assistant">
            <h2>You decide what leaves.</h2>
            <p>
              Preview two workflows planned beyond the first release. Review an
              assistant request or erase a speaker’s voiceprints on every synced
              device.
            </p>
            <div className="pair">
              <Assistant />
              <People />
            </div>
          </section>
          <section className="chapter" id="developers">
            <h2>Five Doors. One contract.</h2>
            <p>
              Follow the same transcript search through the CapabilityContract.
              Compare the local command with the planned HTTP and MCP
              interfaces.
            </p>
            <Doors />
          </section>
          <section className="closing text-center">
            <CoMinutesLogo size={52} />
            <h2>Keep your meeting history.</h2>
            <p>
              Open source under AGPL-3.0. Your vault uses SQLite, FTS5 search
              and content-addressed blobs. Full lossless export and restore are
              planned.
            </p>
            <button
              className="primary"
              aria-haspopup="dialog"
              onClick={() => modal.current?.showModal()}
            >
              Join the waitlist <Icon name="arrow" size={16} />
            </button>
          </section>
        </div>
      </main>
      <footer className="wrap flex items-center justify-between">
        <a href="#top">
          <CoMinutesWordmark size={20} />
        </a>
        <a href={docs}>
          Docs <Icon name="external" size={13} />
        </a>
        <a href={repo + "/blob/main/LICENSE"}>AGPL-3.0</a>
      </footer>
    </div>
  );
}
