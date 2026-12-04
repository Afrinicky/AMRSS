import Link from "next/link";
import { redirect } from "next/navigation";

import { PasswordField } from "@/components/password-field";
import { CultureMark } from "@/components/shell";
import { SubmitButton } from "@/components/submit-button";
import { ApiError, ApiUnavailableError, login } from "@/lib/api";
import { setSession } from "@/lib/session";

export const metadata = { title: "Sign in" };

async function signIn(formData: FormData) {
  "use server";

  const identifier = String(formData.get("identifier") ?? "");
  const password = String(formData.get("password") ?? "");

  try {
    const tokens = await login(identifier, password);
    await setSession(tokens.access_token);
  } catch (error) {
    // Three outcomes, and telling them apart is the whole point. A rejected
    // credential is the person's problem to fix; an unreachable service is not,
    // and saying "sign-in failed" for it sends someone hunting for a password
    // that was never wrong.
    const message =
      error instanceof ApiUnavailableError
        ? "The surveillance service is not responding. If it has been quiet for a while " +
          "it is waking up — wait a moment and sign in again."
        : error instanceof ApiError
          ? error.message
          : "Sign-in failed. Please try again.";
    redirect(`/console/signin?error=${encodeURIComponent(message)}`);
  }
  redirect("/console");
}

const FIELD =
  "h-11 w-full rounded-lg border border-line bg-surface px-3 text-sm text-ink transition-[border-color,box-shadow] duration-150 hover:border-brand-300 focus:border-brand-600 focus:outline-none focus:ring-2 focus:ring-brand-600/20";

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const { error } = await searchParams;

  return (
    /**
     * Two panels: whose system this is, and the way into it.
     *
     * The left panel is one flat deep green with the mark centred on it — no
     * gradient, no pattern, no illustration. It used to carry a disk-diffusion
     * plate, and the plate was the problem: a scatter of pale colonies is a
     * texture, and a texture behind a national mark reads as noise rather than
     * as a surface. The national flag runs as a seam down its inner edge and
     * again across the top of the card, which is the one place colour is spent
     * here.
     *
     * The panel collapses below `lg`. On a phone it would push the form off
     * the first screenful, and the form is the job.
     */
    <div className="grid min-h-screen lg:grid-cols-[1.05fr_minmax(27rem,0.95fr)]">
      <aside className="signin-panel relative hidden flex-col justify-between px-14 py-14 lg:flex">
        <div className="flex flex-1 flex-col items-center justify-center text-center">
          <CultureMark className="size-24 text-on-brand" />
          <span className="mt-6 text-3xl font-semibold tracking-tight text-on-brand">
            AMR<span className="accent-text">SS</span>
          </span>
          <p className="measure mt-2 text-sm text-on-brand-muted">
            Antimicrobial Resistance Surveillance System
          </p>
        </div>

        <p className="measure text-xs text-on-brand-muted">
          Access is limited to authorised institutional users. All sign-in attempts are
          recorded.
        </p>
      </aside>

      <main className="flex items-center justify-center bg-surface px-6 py-12 sm:px-10">
        <div className="w-full max-w-md">
          {/* The mark again, for the narrow layout where the brand panel is
              gone. Hidden above `lg` so the logo never appears twice. */}
          <div className="mb-7 flex items-center gap-2.5 text-brand-700 lg:hidden">
            <CultureMark className="size-8" />
            <span className="text-xl font-semibold tracking-tight text-ink">
              AMR<span className="text-brand-700">SS</span>
            </span>
          </div>

          <div className="signin-card enter">
            <span aria-hidden className="signin-flag" />

            <div className="px-6 py-7 sm:px-8">
              <h1 className="text-2xl font-semibold tracking-tight text-ink">Sign in</h1>
              <p className="measure mt-1.5 text-sm text-ink-muted">
                Use the same username and password as the AMRSS uploader.
              </p>

              <form action={signIn} className="mt-7 space-y-4">
                <div className="enter" style={{ animationDelay: "60ms" }}>
                  <label htmlFor="identifier" className="block text-sm font-medium text-ink">
                    Username or email
                  </label>
                  <input
                    id="identifier"
                    name="identifier"
                    type="text"
                    autoComplete="username"
                    autoCapitalize="none"
                    spellCheck={false}
                    required
                    className={`mt-1.5 ${FIELD}`}
                  />
                </div>

                <div className="enter" style={{ animationDelay: "120ms" }}>
                  <label htmlFor="password" className="block text-sm font-medium text-ink">
                    Password
                  </label>
                  <PasswordField
                    id="password"
                    name="password"
                    autoComplete="current-password"
                    required
                    className={`mt-1.5 ${FIELD}`}
                  />
                </div>

                {error ? (
                  <p
                    role="alert"
                    className="enter rounded-lg border border-sir-r/35 bg-sir-r/8 px-3 py-2.5 text-sm text-ink"
                  >
                    {error}
                  </p>
                ) : null}

                <div className="enter" style={{ animationDelay: "180ms" }}>
                  <SubmitButton
                    pendingLabel="Signing in…"
                    className="h-11 w-full rounded-lg bg-brand-600 px-4 text-sm font-medium text-white transition-[background-color,transform] duration-150 hover:bg-brand-700 active:scale-[0.99] disabled:opacity-70"
                  >
                    Sign in
                  </SubmitButton>
                </div>
              </form>
            </div>
          </div>

          <p className="mt-6 text-xs text-ink-muted lg:hidden">
            Access is limited to authorised institutional users. All sign-in attempts are
            recorded.
          </p>

          <p className="mt-6 text-xs text-ink-muted">
            <Link href="/" className="font-medium text-brand-700 underline">
              Regional dashboard
            </Link>{" "}
            is open without an account.
          </p>
        </div>
      </main>
    </div>
  );
}
