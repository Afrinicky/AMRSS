# Connecting your first real laboratory

`docs/DEPLOYMENT.md` is how the three services get created. This is the shorter
path for a deployment where they already exist: confirm the wiring, enrol the
laboratory, install the uploader, then turn the deployment from a demonstration
into a production one.

Work through it in order. Step 6 is deliberately last, because it cannot be
undone from the console once real data is in.

---

## The shape of it, in one picture

Nothing "connects the server to the app" by hand. Both halves follow the
GitHub repository, and each watches a different part of it:

```
                        github.com/Afrinicky/AMRSS
                                   │
            ┌──────────────────────┴───────────────────────┐
            │                                              │
   Render watches the repo                       Vercel watches the repo
   builds infra/docker/api.Dockerfile            builds apps/web
   reads  infra/render/render.yaml               root directory: apps/web
            │                                              │
            ▼                                              ▼
   https://YOUR-API.onrender.com  ◀── AMRSS_API_URL ──  https://YOUR-SITE.vercel.app
            │                             (server-side only)             │
            ▼                                                            ▼
         Neon Postgres                                             the browser
            ▲
            │  one gzipped batch, up to 64 MB
   the laboratory's uploader (Windows)
```

Three facts worth holding on to:

- **A push to the development branch deploys nothing.** Both services build
  from the branch you point them at. Merging to that branch is the deploy.
- **The browser never talks to the API.** The dashboard calls it from Vercel's
  own servers, so `AMRSS_API_URL` has no `NEXT_PUBLIC_` prefix and the API
  address never reaches a browser.
- **The uploader does not talk to Vercel at all.** It submits straight to
  Render, which is why the API is a container there and not a Vercel function:
  a 64 MB batch is far past what a serverless function will accept.

---

## 1. Confirm the three services are wired

Four checks. Each tells you something different, and the order matters —
a failure at one explains every failure below it.

**Is the API alive, and can it reach the database?**

```bash
curl https://YOUR-API.onrender.com/health/ready
```

`{"status":"ready", ...}` means it reached Neon. `/health` answering `ok` only
means the process started; it is the heartbeat's endpoint, not yours. If this
hangs for about a minute and then answers, the service was asleep and that is
normal on the free tier.

**Is the dashboard pointed at that exact API?**

Vercel → your project → Settings → Environment Variables. `AMRSS_API_URL` must
be set for **Production** and **Preview**, with no trailing slash, and the
hostname must match what you just curled. Render appends a suffix when a
service name is taken, so `amrss-api` can really be `amrss-api-yklb` — a stale
hostname here is the single commonest cause of a dashboard that loads but shows
nothing.

**Is Vercel building the dashboard and not the API?**

Settings → Build and Deployment → Root Directory must read `apps/web`. Left at
the repository root, Vercel finds the API's Python and tries to build that
instead.

**Is Render following the branch you are merging to?**

Render → your service → Settings → Build & Deploy → Branch. Whatever it says is
what deploys. Same question on Vercel: Settings → Git → Production Branch.

Then confirm the round trip for real: open the dashboard, sign in, and check
that a page with figures on it renders. That exercises browser → Vercel →
Render → Neon in one go, which no amount of checking settings does.

---

## 2. Register the laboratory

In the dashboard, as an account that may enrol facilities:

1. **Administration → Facility enrollment**.
2. Add the laboratory's **district** if it is not already there.
3. **Register a laboratory** — its name, its district, and its coordinates if
   you have them (they put it on the map).
4. Note the **facility code** the platform issues. The uploader declares it with
   every batch and the platform refuses a batch declaring a different one.
5. **Issue an enrollment code** for that facility. It is single-use and expires.
   It is how the laboratory's machine learns its own address and code without
   anybody typing either.

Give the laboratory the enrollment code by a channel you trust. It is a
credential for the duration of its life.

---

## 3. Build and install the uploader

The laboratory runs Windows; you probably do not. Build the installer on a
GitHub-hosted Windows runner:

- **Actions → Uploader installers → Run workflow.** Leave the release tag empty
  for a build you download from the run, or fill in `uploader-v0.5.4` to
  publish a GitHub Release — a durable link you can send a facility, rather
  than a run artifact that expires and needs a GitHub account to fetch.

The tag must match the version in `apps/uploader/package.json`, which is
`0.5.1`.

Before that build, set the repository variables the installer bakes in, so the
laboratory is never asked for a server address (Settings → Secrets and
variables → Actions → **Variables**):

| Variable | Value |
|---|---|
| `AMRSS_API_URL` | `https://YOUR-API.onrender.com` |
| `AMRSS_WEB_URL` | `https://YOUR-SITE.vercel.app` |
| `AMRSS_SUPPORT_CONTACT` | who the software names when it cannot reach the service |

`AMRSS_API_URL` is the same variable the heartbeat workflow reads to keep the
free instance awake, so setting it does two jobs.

**The installer is unsigned** until a code-signing certificate is bought.
Windows will warn. Tell the facility's IT that, honestly, rather than coaching
anyone to click through a security warning.

---

## 4. The laboratory's own setup, once

On the laboratory workstation, in the uploader:

1. **Redeem the enrollment code.** The machine learns its facility code and the
   programme's addresses from it.
2. **WHONET data — choose every year.** WHONET's own convention is a data file
   per year, and the uploader reads several as one body of data. A laboratory
   recording since 2025 selects its 2025 and 2026 files together. One that keeps
   everything in one file chooses the one.
3. **Confirm the column mapping** the uploader reports. Read it against the
   laboratory's actual export rather than nodding it through. A column left
   unmapped stops the upload and says so; a column mapped *wrongly* reads
   plausibly and is wrong, and that is the highest-risk assumption in the whole
   system.
4. **History contributed** — leave it at everything in the files unless the
   facility has agreed otherwise. This is what makes the backfill automatic:
   the first upload carries every validated isolate in every file it was given,
   2025 included, because the platform has accepted nothing from this facility
   yet. Later uploads carry only what is new.
5. **Work the validation queue down**, then prepare a batch. Each finding names
   the specimen it is about and opens the record for correction — including the
   susceptibility results, which can be corrected or withdrawn one cell at a
   time. A first upload of several years will raise findings in the hundreds;
   a laboratory that would rather contribute its clean records now and fix the
   rest afterwards turns off **Never send while any record has a must-fix
   finding** under Settings → Upload schedule. Records carrying a finding then
   stay at the laboratory and upload on a later run once they are corrected.
   The review screen states exactly what is in the batch before anything is
   sent.

Then brief the facility on **salt custody**. The linkage key that lets repeat
isolates from one patient be recognised is derived from a salt file that never
leaves that computer. A facility that loses it cannot regenerate its historical
keys and deduplication quietly degrades. The irreversibility is the point; the
backup routine is an operational commitment.

Expect the first upload to be the large one. A few years of one laboratory is
well inside the 64 MB limit.

---

## 5. Review what arrives

Not every batch is accepted on arrival. A batch whose quality checks raised
anything is held, and nothing in it reaches an antibiogram until somebody with
authority over that laboratory decides on it. This is the step that was missing
when the laboratory says it has submitted and the figures do not move.

Two screens do the same job, for whoever is at which machine:

- **Web console → Administration → Submissions** (`/console/admin/submissions`).
  What is waiting is at the top, each with the findings that held it and how
  many records each affects; the recent decisions are below, each with the
  reason it was given.
- **Uploader → Submissions**. The same queue for an administrator working at a
  laboratory workstation.

Both are scoped: a district administrator sees the laboratories in their
district, a regional administrator those in their region, a superadmin all of
them. A laboratory sees its own batches and is told it cannot decide on them.

The decisions offered are the ones that batch may actually move to, and the
platform refuses any other — so a screen that offers a decision is a screen
whose decision will be recorded.

| Decision | What it means |
|---|---|
| **Accept** | The findings were checked and the data stands. Its isolates enter the antibiogram |
| **Quarantine** | Held back pending something off-platform. Nothing is counted; it can be accepted later |
| **Reject** | Not to be used. The laboratory corrects and sends again |
| **Retract** | An accepted batch withdrawn from the figures. Never a deletion — the batch and its reason stay on the record |

A reason is required and is recorded against the batch with the name of whoever
gave it. Accepting a held batch without reading its findings is the one thing
this screen is built to make awkward: the findings are in front of the
decision, not behind a link.

---

## 6. Turn the deployment production

Only once a real laboratory's data is about to arrive, and **create your own
administrator account first** — the platform refuses to leave itself with no
one able to manage accounts, and that refusal is the safeguard working.

1. Sign in as a seeded administrator, **Administration → Accounts**, create
   your own system administrator, sign out, sign in as that account.
2. **Deactivate every `@amrss-demo.org` account.** There are six, and this is
   the urgent one — see below.
3. **Remove the demonstration block's facilities.** Not optional once real data
   is coming — see below.
4. Render → Environment: set `AMRSS_ENVIRONMENT` to `production` and
   `AMRSS_BOOTSTRAP` to `none`. Save, which redeploys.
5. Re-check `/health/ready`, then sign in with your own account.

### What `production` does not do

It refuses to *create* the demonstration block and its accounts. It does
nothing whatever to ones that are already there, and the order above is written
that way because both outlive the switch:

**The six demonstration accounts keep working.** `super.admin@`, `amr.admin@`,
`district.admin@`, `facility.admin@`, `lab@` and `clinician@`, all
`@amrss-demo.org`, all still signing in with the password printed in
`docs/DEPLOYMENT.md` §4 — including a superadmin. Deactivating them is one
action each, takes effect immediately, and is reversible; deleting them is
permanent and asks you to type the account's email to confirm. Deactivate
first: that is what closes the hole. Delete later, as housekeeping. Either way
the audit trail survives — a deleted account stays named in every entry it
produced, because the actor's label is recorded immutably rather than looked up.

The platform will refuse to leave itself with no account able to manage users,
so do this from your own administrator account and it will stop you before you
lock yourself out.

**The synthetic isolates keep being counted.** The Ahafo block's nine `Demo
Laboratory 01`–`09` facilities (`AHA-001` to `AHA-009`) and their several
thousand isolates stay in the database and in every national figure. The moment
a real laboratory contributes, the national antibiogram becomes a blend of real
and synthetic data, and nothing on screen says so. Check what the deployment is
currently serving with:

```bash
curl -s https://YOUR-API.onrender.com/api/v1/public/specimens
```

Retire the demonstration facilities before the first real upload, not after.

`production` refuses synthetic data and known-password accounts, so the switch
and the retiring of the demonstration data are the same act and cannot be
half-done. That is deliberate, and it is why this step is last.

Then the things that are not the software's to do for you:

- [ ] **Check the breakpoint table published itself.** Every deploy publishes
      the shipped edition — CLSI M100 36th edition (2026), 707 criteria — if
      the programme has none, and leaves any later edition an administrator
      published alone. Confirm it on **Settings → Breakpoints**, or with
      `GET /api/v1/breakpoints/active`. Until a table is in force, zone
      diameters and MICs are stored but never interpreted, and the antibiogram
      reports them as awaiting interpretation rather than as figures. To put a
      newer edition in force, import it there; it supersedes rather than
      overwrites, so results already interpreted keep citing the edition they
      were interpreted under. Interpretation itself needs no attention:
      measurements are interpreted on upload, on acceptance, when a table is
      imported or published, and for any backlog on every deploy.
      `docs/DEPLOYMENT.md` §7.
- [ ] **Neon**: enable point-in-time restore, and test a restore. A backup
      nobody has restored is a belief, not a backup.
- [ ] **Render**: a paid instance if a cold start is not acceptable once real
      users depend on it.
- [ ] **Set the reporting threshold.** The platform ships at n≥30 (CLSI M39),
      which on a programme's first months of data withholds nearly every
      percentage — the antibiogram and empiric guidance say "no agent reaches
      the reporting threshold" and look broken. **Administration → Reporting
      thresholds** is where a superadmin chooses it, together with the n<5
      small-cell privacy floor. A change publishes a dated rule set with the
      reason and the publisher's name and supersedes the one in force; it
      never edits it, so figures already circulated keep citing the rule that
      produced them. What is published governs every figure at once — the
      antibiogram, the breakdowns, the map, the trends and the reports are
      recomputed from the isolates under it, whatever period the data covers
      and whether the results arrived last year or this afternoon. The
      page asks for no effective date, because a threshold is not dated to a
      period of data — the one in force governs the whole accumulated record.
      Every installed uploader follows it too, from 0.5.6: its Analysis
      screens read the published threshold rather than a number set at the
      bench, and pick up a change within ten minutes of it being published.
      One thing the threshold cannot explain: a figure withheld because no
      breakpoint table has interpreted its measurements. Those read as
      *awaiting interpretation*, with the count stated above every antibiogram,
      and no threshold releases them — load a table instead.
- [ ] **Review the data headers.** **Administration → Data headers** lists
      what the platform collects and which headers a laboratory must map
      before it may upload. Twenty-three ship, keyed as the uploader's reader
      names them. Two things are worth doing before the first laboratory is
      enrolled: add the column names your national WHONET configuration uses,
      so detection proposes the right mapping at every bench rather than
      leaving each one to correct it; and decide which optional headers are
      compulsory for this programme. Marking one compulsory after
      laboratories are running holds their uploads until they answer it,
      which is the point of marking one, but it is a decision to take
      deliberately rather than discover.
- [ ] **Decide what a header you add is for.** A header the programme adds is
      held at the laboratory unless it is marked **Transmitted**. Held means
      the laboratory maps it, reads it, sees it on the record and gets it in
      its own workbook, and the value never leaves the building. Marked
      transmitted, it travels with the batch and is stored against the isolate.
      Neither setting makes it an analytic dimension: it is carried and shown,
      not aggregated. A header that names a direct patient identifier — a name,
      a hospital number, a ward, a bed, an attending clinician — cannot be
      transmitted whatever it is marked; the uploader refuses the batch and
      names the header, because SDD 3.1 is not a default a settings screen may
      override.
- [ ] Review the remaining provisional methodology values
      (`docs/STANDARDS.md`). Every figure computed under one says
      "provisional" until they are approved.

Known gaps are listed plainly at the end of `docs/DEPLOYMENT.md`. The two that
matter most on day one: there is **no MFA**, and there is **no self-service
password recovery** — a forgotten password is reset by an administrator who can
confirm who is asking, which needs an administrator to be reachable.

---

## When something is wrong

| What you see | Where to look first |
|---|---|
| Dashboard loads, every page says it could not be loaded | `AMRSS_API_URL` on Vercel, against the real Render hostname |
| Dashboard is slow on the first visit, then fine | The free instance was asleep. §2.1 of `docs/DEPLOYMENT.md` |
| Vercel build fails mentioning FastAPI | Root Directory is not `apps/web` |
| Render deploy fails on `invalid channel_binding` | A second `?` was appended to the Neon URL. §1 of `docs/DEPLOYMENT.md` |
| Upload refused: facility code | The code in the uploader is not the code the platform issued |
| Upload refused: uploader version | `AMRSS_MINIMUM_UPLOADER_VERSION` is above the installed build |
| Antibiogram nearly empty, data present | No breakpoint table loaded |
| A laboratory's older years are missing | Only one WHONET file was chosen, or the history window names a later date. Both are on the uploader's **Settings → WHONET data** |
| Uploader will not approve, and will not send | Findings are outstanding and the facility has asked never to send while any remain. Either fix them — the queue names the specimen for each and the record opens from it — or turn off **Never send while any record has a must-fix finding** under Settings → Upload schedule, which sends the clean records and keeps the rest at the laboratory |
| "Confirm and send" stays disabled after a batch prepares | The data has not been approved since it last changed. Validation → **Approve this data for upload**. The approval lapses by design whenever WHONET writes another result |
| Pressed "Confirm and send", nothing happened, nothing reached the platform | A send that could not reach the server at all. From 0.5.2 the reason is stated on the Upload screen and recorded under **Recent attempts**; on earlier builds it failed silently and left no trace. The common cause is a platform on a free Render instance that sleeps when idle: the first send of the day is dropped while it wakes. 0.5.2 waits two minutes and retries once |
| Uploader freezes for minutes on Prepare or Confirm and send; pointer spins; Windows says "Not Responding" | Fixed in 0.5.3. Before it, preparing a batch re-derived a linkage key for every patient in the laboratory's whole history, every time, on the thread that draws the window — so the wait grew with every month of use and the application stopped responding while it ran. 0.5.3 derives off that thread and keeps the keys, so the first prepare counts its way through the back history once and every later one is immediate. The automatic schedule did the same thing unprompted, which is why it could also freeze when nobody had clicked anything |
| First prepare after upgrading to 0.5.3 still takes a few minutes | Expected once. The keyring starts empty, so the whole back history is derived that one time, with a count on screen. It is written to `linkage-keys.json` and not repeated |
| Every antibiogram cell says "below the reporting threshold" | Too few isolates for the threshold in force, which ships at n≥30. It is a programme decision, not a fixed rule: **Administration → Reporting thresholds** shows what it is and lets a superadmin publish a different one. The page says what each threshold withholds before it is moved |
| A laboratory's own Analysis screen withholds at a different number from the platform | Only on an uploader before 0.5.6, where the threshold was a local setting. From 0.5.6 it is read from the platform and the Settings field states it instead of offering it. An installation that has never signed in shows the installer's 30 and says so |
| A district breakdown withholds a cell the antibiogram published | The small-cell privacy floor (n<5) and the reporting threshold are different numbers doing different jobs — the floor guards against identifying a patient, the threshold against publishing arithmetic as evidence. Both are on the same page, and the floor may not be set above the threshold |
| A batch is held for regional review and no admin can find a screen for it | The web console has **Administration → Submissions** (`/console/admin/submissions`), and the uploader has its own **Submissions**. Both need the `batch:review` permission, which the district, regional and super administrators hold. If neither screen is there, the deployment predates them: redeploy the API and the web app |
| Submissions says a batch is waiting, then shows an empty page | Fixed in 0.5.4. The platform did not send the list of decisions a batch may move to, and the screen threw while drawing the row — heading and count, then nothing. It needs both halves redeployed: an older API with a 0.5.4 uploader shows the rows and offers no decision |
| The uploader's breakpoint table is empty again after signing in | Fixed in 0.5.4, on both sides. The sign-in sync used to write whatever the platform answered, and a deployment that had never published a table answered with nothing. Now the platform publishes the shipped edition on deploy, an empty answer never replaces a loaded table, and a bench with nothing loaded takes the shipped edition at start-up |
| Nothing on the public site, and Submissions is empty | Then no batch ever arrived — this is not a display problem. Check **Recent attempts** on the uploader's Upload screen for what the last send said. A batch that arrived would be listed in Submissions whatever its status, including rejected and held |
