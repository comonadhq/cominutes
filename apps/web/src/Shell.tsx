"use client";

import { CoMinutesWordmark } from "@cominutes/ui";
import {
  createContext,
  use,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { loadAnalytics } from "./analytics";
import { Icon } from "./Icon";
import { architecture, company, contact, licence, office, repo } from "./links";
import { toggleTheme, useTheme } from "./useTheme";
import { Waitlist } from "./Waitlist";

const sections = [
  ["Workspace", "workspace"],
  ["Recording", "capture"],
  ["Plaud import", "devices"],
  ["Assistant & People", "assistant"],
] as const;
const siteLinks = [
  ["Guides", "/guides"],
  ["About", "/about"],
  ["FAQ", "/faq"],
] as const;
const footerLinks = [
  ...siteLinks,
  ["Compare", "/compare/local-first-vs-cloud-recorders"],
  ["Architecture", architecture],
  ["Privacy", "/privacy"],
  ["Terms", "/terms"],
  ["GitHub", repo],
  ["AGPL-3.0", licence],
] as const;

function Logo({ href, size }: { href: string; size: number }) {
  return (
    <a href={href} aria-label="CoMinutes home">
      <span aria-hidden="true" className="flex">
        <CoMinutesWordmark size={size} />
      </span>
    </a>
  );
}

function Nav({ path }: { path: string }) {
  const mode = useTheme();
  const [menu, show] = useState(false);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const anchor = (id: string) => (path === "/" ? "" : "/") + "#" + id;
  const current = (href: string) =>
    path === href || path.startsWith(href + "/") ? "page" : undefined;
  function toggleMenu(event: MouseEvent<HTMLButtonElement>) {
    menuTriggerRef.current = event.currentTarget;
    show((open) => open === false);
  }
  const topLinks = (className?: string) => (
    <>
      <a className={className} href={anchor("privacy")}>
        Privacy
      </a>
      <a className={className} href={anchor("developers")}>
        Developers
      </a>
      {siteLinks.map(([name, href]) => (
        <a
          key={href}
          className={className}
          href={href}
          aria-current={current(href)}
        >
          {name}
        </a>
      ))}
    </>
  );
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
      <nav className="wrap flex items-center" aria-label="Main">
        <Logo href={path === "/" ? "#top" : "/"} size={24} />
        <div className="links flex items-center">
          <button aria-expanded={menu} onClick={toggleMenu}>
            Product
            <Icon name="chevron" size={14} />
          </button>
          {topLinks()}
        </div>
        <div className="nav-actions flex items-center">
          <button
            className="theme"
            aria-label={mode === "dark" ? "Use light mode" : "Use dark mode"}
            onClick={toggleTheme}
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
            aria-label={menu ? "Close navigation" : "Navigation"}
            aria-expanded={menu}
            onClick={toggleMenu}
          >
            <Icon name={menu ? "close" : "menu"} size={21} />
          </button>
        </div>
        {menu && (
          <div className="dropdown" onClick={() => show(false)}>
            {sections.map(([name, id]) => (
              <a key={id} href={anchor(id)}>
                {name}
              </a>
            ))}
            {topLinks("mobile-menu")}
          </div>
        )}
      </nav>
    </header>
  );
}

function Footer({ path }: { path: string }) {
  return (
    <footer className="wrap">
      <div className="footer-top">
        <Logo href={path === "/" ? "#top" : "/"} size={20} />
        <nav aria-label="Footer">
          {footerLinks.map(([name, href]) => (
            <a key={href} href={href}>
              {name}
            </a>
          ))}
        </nav>
      </div>
      <p className="imprint">
        {`CoMinutes is operated by ${company.name}, registered in England and Wales, company number ${company.number}. Registered office: ${office}. VAT number: ${company.vat}. Contact: `}
        <a href={"mailto:" + contact}>{contact}</a>.
      </p>
    </footer>
  );
}

function focusable(dialog: HTMLDialogElement) {
  return [
    ...dialog.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), input:not([hidden]):not([tabindex="-1"])',
    ),
  ];
}

function trapTab(event: KeyboardEvent<HTMLDialogElement>) {
  const items = focusable(event.currentTarget);
  const first = items[0];
  const last = items.at(-1);
  const edge = event.shiftKey ? first : last;
  if (document.activeElement !== edge) return;
  event.preventDefault();
  (event.shiftKey ? last : first)?.focus();
}

type OpenWaitlist = (event: MouseEvent<HTMLElement>) => void;
const WaitlistOpener = createContext<OpenWaitlist>(() => {});

export function Shell({
  path,
  children,
}: {
  path: string;
  children: ReactNode;
}) {
  const modal = useRef<HTMLDialogElement>(null);
  const background = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement>(null);

  useEffect(() => loadAnalytics(document, window.location.hostname), []);

  const open: OpenWaitlist = (event) => {
    const dialog = modal.current;
    if (!dialog) return;
    opener.current = event.currentTarget;
    dialog.showModal();
    background.current?.setAttribute("inert", "");
    const email = dialog.querySelector<HTMLElement>("#launch-email");
    (email ?? focusable(dialog)[0])?.focus();
  };
  function release() {
    if (!background.current?.hasAttribute("inert")) return;
    background.current.removeAttribute("inert");
    opener.current?.focus();
  }
  function close() {
    modal.current?.close();
    release();
  }

  return (
    <div id="top">
      <div ref={background}>
        <a className="skip" href="#content">
          Skip to content
        </a>
        <Nav path={path} />
        <main id="content" tabIndex={-1}>
          <WaitlistOpener value={open}>{children}</WaitlistOpener>
        </main>
        <Footer path={path} />
      </div>
      <dialog
        ref={modal}
        aria-labelledby="signup-title"
        className="signup-dialog"
        onClose={release}
        onKeyDown={(event) => {
          if (event.key === "Tab") trapTab(event);
          if (event.key === "Escape") {
            event.preventDefault();
            close();
          }
        }}
      >
        <Waitlist onClose={close} />
      </dialog>
    </div>
  );
}

export function WaitlistTrigger({
  className,
  children,
}: {
  className: string;
  children: ReactNode;
}) {
  const open = use(WaitlistOpener);
  return (
    <button className={className} aria-haspopup="dialog" onClick={open}>
      {children}
    </button>
  );
}

export function JoinButton() {
  return (
    <WaitlistTrigger className="primary">
      Join the waitlist <Icon name="arrow" size={16} />
    </WaitlistTrigger>
  );
}
