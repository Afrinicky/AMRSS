import type { Metadata } from "next";
import "./globals.css";

/**
 * How long Vercel lets a server render run, in seconds.
 *
 * Every page here renders on the server and waits for the surveillance API,
 * which on the free tier may be spinning up — roughly a minute after fifteen
 * minutes of inactivity. Vercel's default budget is well short of that, and a
 * render it cuts short becomes a platform 504: a page this application never
 * gets to render, explain, or offer to retry.
 *
 * 60 is deliberately the *plan-independent* ceiling. It is the maximum a Hobby
 * function may declare without Fluid compute, and comfortably inside the limit
 * with it, so this holds whether or not that setting is ever changed. The
 * client's own deadline (`API_TIMEOUT_MS`, 50s) sits inside it on purpose.
 */
export const maxDuration = 60;

export const metadata: Metadata = {
  title: {
    default: "AMRSS — Antimicrobial Resistance Surveillance System",
    template: "%s · AMRSS",
  },
  description:
    "Continuously updated antimicrobial susceptibility and resistance intelligence derived from routine microbiology data.",
};

/**
 * Applying a remembered theme before the first paint.
 *
 * Light is the default, so the markup ships light and nothing here runs for
 * most people. Where somebody has chosen dark, the attribute has to be on
 * `<html>` before the browser paints, or the page flashes white and then
 * inverts — which is worse than not offering the choice at all.
 *
 * It cannot be done on the server without reading a cookie in the root layout,
 * and that would make every statically rendered public page dynamic to carry a
 * preference the public pages do not even offer. So: four lines, inline, in
 * `<head>`, wrapped against a browser that refuses storage in private mode.
 */
const APPLY_THEME = `try{if(localStorage.getItem('amrss-theme')==='dark')document.documentElement.dataset.theme='dark'}catch(e){}`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    // The script below may set `data-theme` before React hydrates, which is
    // exactly the mismatch this suppresses — and the only one: it applies to
    // this element's own attributes, not to anything inside it.
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: APPLY_THEME }} />
      </head>
      <body className="min-h-screen">{children}</body>
    </html>
  );
}
