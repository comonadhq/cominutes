import type { Metadata } from "next";
import type { ReactNode } from "react";
import favicon from "../../../../assets/brand/favicon.svg";
import { origin } from "../links";
import { restoreTheme, themeCss } from "../theme";
import "../style.css";

export const dynamic = "error";

export const metadata: Metadata = {
  metadataBase: new URL(origin),
  referrer: "no-referrer",
  icons: [
    { rel: "icon", url: "/favicon.ico", sizes: "32x32" },
    { rel: "icon", url: favicon.src, type: "image/svg+xml" },
  ],
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en-GB" suppressHydrationWarning>
      <head>
        <style dangerouslySetInnerHTML={{ __html: themeCss }} />
        <script dangerouslySetInnerHTML={{ __html: restoreTheme }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
