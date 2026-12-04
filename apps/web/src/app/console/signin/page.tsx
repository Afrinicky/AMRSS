import Link from "next/link";
import { redirect } from "next/navigation";

import { CulturePlate } from "@/components/culture-plate";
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
  "h-12 w-full rounded-xl border border-line bg-surface px-3.5 text-[0.9375rem] text-ink transition-[border-color,box-shadow] duration-150 hover:border-brand-300 focus:border-brand-600 focus:outline-none focus:ring-2 focus:ring-brand-600/20";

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
     * The left is one flat deep green behind the disk-diffusion plate — the
     * image the whole product is built around, and the only decoration in it
     * that says what the system measures without asserting a figure.
     *
     * The right is the job, and it is sized like it. The card runs to 32rem
     * inside a column that holds it with room to breathe rather than a small
     * box adrift in a white field: at 1440px it is a little under a quarter of
     * the viewport, which is what makes it read as the subject of the screen
     * and not a widget on it. Type is set a step up from the console's, for
     * the same reason — this is the one page where there is nothing else to
     * read.
     *
     * The panel collapses below `lg`. On a phone it would push the form off
     * the first screenful.
     */
    <div className="grid min-h-screen lg:grid-cols-[1fr_minmax(32rem,0.86fr)]">
      <aside className="signin-panel relative hidden flex-col justify-between gap-10 px-14 py-14 lg:flex">
        <div>
          <div className="flex items-center gap-3.5 text-on-brand">
            <CultureMark className="size-11" />
            <span className="text-[1.75rem] font-bold tracking-tight">
              AMR<span className="accent-text">SS</span>
            </span>
          </div>
          <p className="measure mt-3 text-[0.9375rem] font-medium text-on-brand-muted">
            Antimicrobial Resistance Surveillance System
          </p>
        </div>

        {/* The disk-diffusion plate. Decorative, and marked so: it says what
            the system measures without asserting a single figure. */}
        <div className="mx-auto w-full max-w-[27rem]">
          <CulturePlate />
        </div>

        <p className="measure text-[0.8125rem] text-on-brand-muted">
          Access is limited to authorised institutional users. All sign-in attempts are
          recorded.
        </p>
      </aside>

      <main className="flex items-center justify-center bg-surface px-6 py-12 sm:px-10">
        <div className="w-full max-w-[32rem]">
          {/* The mark again, for the narrow layout where the brand panel is
              gone. Hidden above `lg` so the logo never appears twice. */}
          <div className="mb-8 flex items-center gap-3 lg:hidden">
            <CultureMark className="size-9 text-brand-700" />
            <span className="text-2xl font-bold tracking-tight text-ink">
              AMR<span className="text-brand-700">SS</span>
            </span>
          </div>

          <div className="signin-card enter">
            <div className="px-8 py-9 sm:px-10 sm:py-10">
              <h1 className="text-[2rem] font-bold leading-tight tracking-tight text-ink">
                Sign in
              </h1>
              <p className="measure mt-2 text-[0.9375rem] text-ink-muted">
                Use the same username and password as the AMRSS uploader.
              </p>

              <form action={signIn} className="mt-8 space-y-5">
                <div className="enter" style={{ animationDelay: "60ms" }}>
                  <label
                    htmlFor="identifier"
                    className="block text-[0.9375rem] font-semibold text-ink"
                  >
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
                    className={`mt-2 ${FIELD}`}
                  />
                </div>

                <div className="enter" style={{ animationDelay: "120ms" }}>
                  <label
                    htmlFor="password"
                    className="block text-[0.9375rem] font-semibold text-ink"
                  >
                    Password
                  </label>
                  <PasswordField
                    id="password"
                    name="password"
                    autoComplete="current-password"
                    required
                    className={`mt-2 ${FIELD}`}
                  />
                </div>

                {error ? (
                  <p
                    role="alert"
                    className="enter rounded-xl border border-sir-r/35 bg-sir-r/8 px-3.5 py-3 text-[0.9375rem] text-ink"
                  >
                    {error}
                  </p>
                ) : null}

                <div className="enter" style={{ animationDelay: "180ms" }}>
                  <SubmitButton
                    pendingLabel="Signing in…"
                    className="h-12 w-full rounded-xl bg-brand-600 px-4 text-[0.9375rem] font-semibold text-white transition-[background-color,transform] duration-150 hover:bg-brand-700 active:scale-[0.99] disabled:opacity-70"
                  >
                    Sign in
                  </SubmitButton>
                </div>
              </form>
            </div>
          </div>

          <p className="mt-6 text-[0.8125rem] text-ink-muted lg:hidden">
            Access is limited to authorised institutional users. All sign-in attempts are
            recorded.
          </p>

          <p className="mt-6 text-[0.8125rem] text-ink-muted">
            <Link href="/" className="font-semibold text-brand-700 underline">
              Regional dashboard
            </Link>{" "}
            is open without an account.
          </p>
        </div>
      </main>
    </div>
  );
}
