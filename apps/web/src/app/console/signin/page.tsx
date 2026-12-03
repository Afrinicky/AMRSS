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

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const { error } = await searchParams;

  return (
    /**
     * Two panels: what this is, and the way in.
     *
     * This screen was a white card on a grey field — the one view in the whole
     * product that carried no brand at all, which is backwards: it is the first
     * thing anyone sees and the only one they see before they have any context
     * for it. It now matches the uploader's sign-in, so the two halves of AMRSS
     * introduce themselves the same way.
     *
     * The left panel collapses below `lg`. On a phone it would push the form
     * off the first screenful, and the form is the job.
     */
    <div className="grid min-h-screen lg:grid-cols-[1.05fr_minmax(26rem,0.95fr)]">
      <aside className="brand-gradient culture-field relative hidden overflow-hidden lg:flex lg:flex-col lg:justify-between lg:gap-10 lg:px-14 lg:py-14">
        <div>
          <div className="flex items-center gap-3 text-on-brand">
            <CultureMark className="size-9" />
            <span className="text-2xl font-semibold tracking-tight">
              AMR<span className="accent-text">SS</span>
            </span>
          </div>
          <p className="measure mt-3 text-sm text-on-brand-muted">
            Antimicrobial Resistance Surveillance System
          </p>
        </div>

        {/* The disk-diffusion plate. Decorative, and marked so: it says what
            the system measures without asserting a single figure. */}
        <div className="mx-auto w-full max-w-[26rem]">
          <CulturePlate />
        </div>

        <p className="measure text-xs text-on-brand-muted">
          Access is limited to authorised institutional users. All sign-in attempts are
          recorded.
        </p>
      </aside>

      <main className="flex items-center justify-center bg-surface px-6 py-12 sm:px-10">
        <div className="w-full max-w-sm">
          {/* The mark again, for the narrow layout where the brand panel is
              gone. Hidden above `lg` so the logo never appears twice. */}
          <div className="mb-8 flex items-center gap-2.5 text-brand-700 lg:hidden">
            <CultureMark className="size-7" />
            <span className="text-xl font-semibold tracking-tight text-ink">
              AMR<span className="text-brand-700">SS</span>
            </span>
          </div>

          <h1 className="text-2xl font-semibold tracking-tight text-ink">Sign in</h1>
          <p className="measure mt-1.5 text-sm text-ink-muted">
            Use the same username and password as the AMRSS uploader.
          </p>

          <form action={signIn} className="mt-7 space-y-4">
            <div>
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
                className="mt-1.5 h-11 w-full rounded-lg border border-line bg-surface px-3 text-sm text-ink transition-colors hover:border-brand-300 focus:border-brand-600"
              />
            </div>

            <div>
              <label htmlFor="password" className="block text-sm font-medium text-ink">
                Password
              </label>
              <PasswordField
                id="password"
                name="password"
                autoComplete="current-password"
                required
                className="mt-1.5 h-11 w-full rounded-lg border border-line bg-surface px-3 text-sm text-ink transition-colors hover:border-brand-300 focus:border-brand-600"
              />
            </div>

            {error ? (
              <p
                role="alert"
                className="rounded-lg border border-sir-r/35 bg-sir-r/8 px-3 py-2.5 text-sm text-ink"
              >
                {error}
              </p>
            ) : null}

            <SubmitButton
              pendingLabel="Signing in…"
              className="h-11 w-full rounded-lg bg-brand-600 px-4 text-sm font-medium text-white transition-colors hover:bg-brand-700 disabled:opacity-70"
            >
              Sign in
            </SubmitButton>
          </form>

          <p className="mt-8 border-t border-line pt-4 text-xs text-ink-muted lg:hidden">
            Access is limited to authorised institutional users. All sign-in attempts are
            recorded.
          </p>

          <p className="mt-8 text-xs text-ink-muted">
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
