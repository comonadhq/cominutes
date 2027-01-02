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
              Record meetings, search transcripts and trace every decision back
              to the audio. Open source, with local AI by default.
            </p>
            <div className="actions flex items-center justify-center gap-3">
              <a
                className="primary"
                href="#workspace"
                onClick={() => play.current?.()}
              >
                <Icon name="play" size={16} />
                Try live demo
              </a>
              <a href={docs}>
                <Icon name="book" />
                Read the docs
              </a>
            </div>
          </div>
          <div className="wrap frame">
            <Workspace ref={play} index={index} {...policy} />
          </div>
        </div>
        <div className="wrap">
          <p className="disclaimer">
            Interactive preview with synthetic data. Everything on this page
            runs locally. Some features are in development.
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
              The all-windows recording HUD preview simulates Electron’s
              setContentProtection. Screen share protection depends on the
              capture app.
            </p>
          </section>
          <section className="chapter" id="privacy">
            <h2>Three choices. Local by default.</h2>
            <p>
              Use Whisper, sherpa-onnx, Ollama or MLX without Python. Bring your
              own key for OpenAI, Anthropic, xAI, Google, OpenRouter or Vercel
              AI Gateway. Choose what each provider can receive.
            </p>
            <Privacy {...policy} models={models} />
          </section>
          <section className="chapter" id="devices">
            <h2>One vault on your devices.</h2>
            <p>
              Your Vault Hub keeps the authoritative copy. Try a simulated
              import, move the hub or revoke a lost phone.
            </p>
            <div className="pair">
              <ImportDemo />
              <Hub />
            </div>
          </section>
          <section className="chapter" id="assistant">
            <h2>You decide what leaves.</h2>
            <p>
              Explore two LocalOnly examples. Try a request for an external
              tool, or remove a speaker’s voiceprints across every synced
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
            <a className="primary" href={repo}>
              <Icon name="github" />
              Explore on GitHub
            </a>
          </section>
        </div>
      </main>
      <footer className="wrap flex items-center justify-between">
        <a href="#top">
          <CoMinutesWordmark size={20} />
        </a>
        <a href={repo + "/blob/main/LICENSE"}>AGPL-3.0</a>
      </footer>
    </div>
  );
}
