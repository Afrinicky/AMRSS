# The desktop application

`apps/uploader` is the desktop half of AMRSS. It runs beside WHONET in a
laboratory, and it runs on an administrator's own machine.

**For a laboratory** it reads the WHONET database, shows the laboratory its own
data interpreted as S/I/R, checks every record before anything is sent, and
submits de-identified surveillance records to the platform.

It is the only part of AMRSS that ever touches identifiable patient data, and
the boundary is structural: what leaves the building is assembled field by field
from an allow-list in `src/core/deidentify.ts`, so a patient name, hospital
number, date of birth, ward, free-text comment or clinical details has no
route out, whatever a facility's WHONET happens to contain.

**For an administrator** it carries the same consoles the browser does —
accounts, the network of regions and laboratories, the submission queues, the
audit trail, and the platform's own regional figures. Administrators are not
facility users and are not asked to pretend to be one: on a machine with no
WHONET file the laboratory modules simply do not appear. Which consoles do
appear is decided by the permissions the platform issued that account, read
from the session rather than from role names written into the client, and every
one of them is refused at the API for an account that should not reach it —
exactly as it is for the browser. Hiding a control is a courtesy, never a
control.

---

## What a laboratory does

**Sign in** with the same username and password as the AMRSS website. That is
the whole screen — two boxes and a button.

Nobody at the bench is asked for a server address. The address is deployment
configuration: the installer is built with it (see below), so the software
already knows where to send data. If an installation has none, the sign-in
screen says the computer has not been connected yet and to ask IT — it does not
present an empty box to someone who has no way to fill it.

**The first time on a computer**, signing in opens *Set up this computer*:
three steps, of which only one asks for anything.

1. **Laboratory** — taken from the account. An account with no laboratory is
   told to ask its AMR administrator; nothing is typed here.
2. **WHONET data file** — one button, *Choose WHONET file*. The columns are
   detected and confirmed in the same step; only a file whose patient, date,
   specimen or organism column cannot be found is sent on to Settings to
   choose them by hand.
3. **Automatic upload** — already on. The step says how long after WHONET goes
   quiet a result is sent.

The screen then offers *Review code mapping* when a code in the file has no
match, or *Go to Home* when nothing does.

What else is set once lives in Settings:

- **WHONET data** — more files. WHONET's own convention is a data file per
  year, so a laboratory enrolling with history adds every year it contributes.
  They are read together as one body of data; a laboratory that keeps
  everything in one file chooses one and nothing else differs.
- **History contributed** — everything in those files, which is the default, or
  only specimens on or after a date the facility names. This governs what
  leaves the building and nothing else: the grid, the checks and this
  laboratory's own analysis always show every isolate in the files.
- **Facility** — the code the regional administrator issued at enrolment,
  replaced by the platform's own answer at every sign-in.

After that the files never move, so the uploader follows them: every result
entered in WHONET appears here, and is uploaded on its own a couple of minutes
after the bench stops typing (see *Automatic uploads*, below).

**The first upload carries the history.** A laboratory enrolling today with
three years in WHONET contributes all three on its first send, because the
uploader reads the whole of every file it has been given and the platform has
accepted nothing from it yet. Nothing has to be asked for, and nothing has to
be done year by year. Later uploads carry only what is new: identity is
computed from each isolate's own content — linkage key, specimen number, date
and organism — never from which file or row it came from, so re-reading a file,
overlapping exports and a year that appears in two files are all harmless.

Two details worth knowing when several files are in use. The **first** file is
the primary: the column mapping was detected against it, and it is the one
corrections are attached to, so it cannot be removed without choosing the files
again. And a file that will not open — archived off the workstation, locked,
moved — is named in the file list with the reason, and the other years are
still read. A year that contributes nothing is never silent.

## What IT does, once per computer

Everything technical lives in one place, labelled for the person it is meant
for: **Settings → Connection (IT)**, also reachable from **Help → Connection
settings** before anyone signs in. It holds the service address, the website
address, how often the connection is checked, and how long the machine may work
offline — with a **Test connection** button, so whoever sets it up finds out
there and then whether it works.

Better still, set nothing: build the installer with the addresses baked in.
`deployment.json` sits beside the application and is written by the build from
the programme's repository variables:

| Variable | What it sets |
|---|---|
| `AMRSS_API_URL` | The service the uploader submits to — the API, not the website |
| `AMRSS_WEB_URL` | The dashboard, for "Open the AMRSS website" |
| `AMRSS_SUPPORT_CONTACT` | Who the software names when it cannot reach the service |

`deployment.example.json` shows the shape. A facility's IT can also drop the
file beside an already-installed application, or correct it, without rebuilding
anything.

---

## The modules

The window is a dark green sidebar beside the work, as on the AMRSS website.
A laboratory account sees five places to go, then the platform consoles its
permissions open, then Breakpoints and Settings. A count beside a menu item is
work waiting: red on Checks for records that cannot upload, gold on Settings
for codes with no match. The foot of the sidebar is the connection (click it
to check again) and the account menu: the live upload window, the AMRSS
website, Settings and Sign out.

| Module | What it answers |
|---|---|
| **Home** | Whether everything is on the platform, what is waiting, and anything that needs a person, each with the button that deals with it. Below that, this laboratory's own figures. |
| **Records** | WHONET's own grid, with interpretations instead of millimetres — switchable back, downloadable either way. |
| **Checks** | What must be fixed before a record can upload, and what goes as recorded. The approval card appears only where the laboratory has asked for sign-off. |
| **Uploads** | What is waiting, the batch preview, *Upload now*, and every batch sent from this computer (hash-chained), automatic or by hand. |
| **Analysis** | One screen, five tabs: Antibiogram, Organisms, Antimicrobials, Specimens & sites, Trends. The menu item reopens the tab last used. |
| **Breakpoints** | The CLSI table itself, laid out as the standard prints it, editable in place. |
| **Settings** | WHONET data, the one Code mapping screen, Uploads, Facility, Display & alerts, Breakpoints, Connection (IT) and About. |

**Light or dark.** The uploader opens light. *Settings → Display & alerts →
Appearance* switches this computer to dark, and it stays dark until switched
back. Clinical colours (S, I, R) keep their meaning in both.

And, for the accounts that hold the permissions for them:

| Console | What it answers | Needs |
|---|---|---|
| **Surveillance map** | Where the results are coming from and what they show, as far as this account may read. No permission gates it: the endpoint resolves the scope itself, so the same screen draws the country for the national programme and one district for a bench. | — |
| **Regional picture** | What the platform's figures say across every contributing facility — antibiogram, trends, signals. Deliberately separate from Analysis, which is this computer's WHONET file. | `surveillance:view_regional` |
| **Submissions** | Which batches are waiting on a decision. | `batch:review` |
| **Accounts** | Who can sign in, what they may do, and where their authority stops. Role changes are their own step. | `user:manage`, `user:manage_facility` |
| **Network** | Regions, districts and laboratories as one structure; enrolment, status, and the breakpoint override. | `facility:enroll`, `block:manage` |
| **Audit trail** | Who did what, filtered by the decisions that change what the platform means. | `audit:read` |
| **Facility register** | What the platform holds about this laboratory, the corrections it has proposed, and — for an administrator — the corrections its laboratories are waiting on. | `facility:propose_details`, `facility:approve_details` |

Every table and figure downloads as `.xlsx`, and every download carries its own
provenance sheet: the filters that produced it, the counting rules behind its
percentages, and the breakpoint edition that interpreted it.

---

## What the uploader excludes, and why

A row is read, counted and shown, but held out of surveillance when:

- **No organism was isolated** — `xxx` (no growth), `xsg` (no significant
  growth), normal or mixed flora. Across the two validation exports these
  accounted for 102 of 183 and 16 of 268 rows. Admitting them would invent
  organisms called "xxx", inflate every workload count and put meaningless rows
  in the antibiogram.
- **Nothing was tested** — an organism with no susceptibility result is not a
  surveillance record. Settings → WHONET data can include these if a facility
  wants them counted.
- **The facility held it out** deliberately, with a reason recorded.

Excluded is not deleted. The counts reconcile against WHONET's own record count,
and Home says how many were held out and why.

---

## Validation

Findings come in two strengths:

- **Must fix** — the record cannot be interpreted at all: no site of collection,
  no specimen date, no patient identifier, an organism or specimen code the
  dictionary does not know, a zone diameter outside the range a disk test
  produces, a specimen date in the future or years before the surveillance
  period. Those records are held back; the rest of the batch still uploads.
- **Advisory** — the record is poorer but real: age, sex or care setting not
  recorded, a duplicate, a date taken from the data-entry column. These upload
  as recorded. Refusing a batch over a missing age would teach people to invent
  ages.

Fixes are made in the uploader. **The WHONET database is never written to** —
it is opened read-only everywhere in the application. Corrections are stored
beside it and re-applied on every read, keeping the laboratory's original value
so the change is reviewable and reversible. A code the dictionary does not hold
is mapped once, in Settings → Code mapping, and the mapping then applies to
every row that uses it.

Where the file itself justifies a repair, it is offered: a row missing its
specimen type but carrying specimen code `11` is offered `ur`, because every
other row in that file with code `11` is urine.

### Finding the record a finding is about

Every finding names the specimen it belongs to — specimen number, patient
identifier, date and organism — not only WHONET's row ordinal, which is not
what anybody searches by and is not even unique once a laboratory has a file
per year. Click the row number, or **Open record**, and the record opens with
the fields the finding names marked. Searching the queue by specimen number,
patient, organism or row narrows it to one. The **Findings by type** table
above it filters the queue to a single kind of finding, which is how a habit
that produced forty of them gets dealt with in one sitting.

The downloaded findings workbook carries the same facts, including the
specimen number and, for a result-level finding, the column it is about.

### Correcting a susceptibility result

A zone of 350 mm is a transposed digit in one cell, not a statement about the
patient. The record panel lists every antimicrobial tested on the isolate and
each is editable: type a zone in millimetres, an MIC, or a category, and what
is typed is read by the same reader the file itself goes through, so it means
exactly what it would mean typed in WHONET.

Clearing a box **withdraws** that result. The agent drops off the isolate
entirely rather than uploading as uninterpretable, because a measurement the
laboratory has retracted is an absence of a result and not a weaker one. The
rest of the plate is kept — which is the point, and the reason this exists:
before it, the only remedy the uploader offered for one bad cell was holding
the whole isolate back.

### Sending the clean records while findings remain

Whether outstanding findings stop the whole upload is the facility's decision,
and it is taken once, under **Settings → Uploads**:

- **Never send while any record has a must-fix finding** — on by default.
  Nothing is sent, by hand or on a schedule, until the queue is clear.
- With it **off**, records carrying a must-fix finding stay at the laboratory
  and every other record is sent. The held-back records upload on a later run,
  once they are corrected; nothing is lost and nothing is sent twice.

Both settings govern the send button as much as the schedule. A laboratory
coming on stream with a few years of history behind it usually wants the second
arrangement: several hundred clean records are worth more to surveillance now
than all of them next month.

---

## Sending, and when a send fails

Pressing **Confirm and send** on the Upload screen is the only moment data
leaves the building. Press **Prepare batch** first: what is about to be sent is
then on screen, and **Confirm and send** is live or carries the reason it is
not.

A send has three possible ends, and the uploader states which:

- **Accepted** — the platform has the records and they are in the aggregates.
- **Held for review** — the platform has the records and a quality finding is
  waiting on a Regional AMR administrator. Nothing is lost.
- **Not sent** — the batch never reached the platform. Nothing was recorded at
  either end, and sending again is safe.

Every attempt is written to the local log whichever way it ends, and the last
five are listed under **Recent attempts** on the Upload screen itself, with
what the platform said. The history on Uploads holds the rest.

A batch that cannot leave is retried once automatically, three seconds later,
and the uploader waits two minutes for an answer before giving up. Resending is
safe: a failure to reach the platform does not prove the batch was not received
— the reply may simply have been lost on the way back — so the platform
recognises a repeat of a batch it already holds and returns that batch's own
outcome instead of recording a second submission. Both exist
for the same reason: a platform hosted on an instance that sleeps when idle
drops the first request after a quiet period while it wakes, and a laboratory
should not have to know that to get its data in. A failure that survives the
retry names its cause — an address that cannot be looked up, a refused
connection, a connection cut off mid-send, a certificate that cannot be
verified — because each has a different remedy.

If the public site shows nothing and the platform's **Submissions** screen is
empty, then no batch has arrived, whatever the uploader's own screens imply.
Read **Recent attempts**: a batch that arrived is listed in Submissions
whatever its status, rejected and held included.

### Why the first batch takes a while, and later ones do not

Every isolate carries a linkage key: an irreversible value derived from the
patient identifier and a salt that never leaves the computer, which is what
lets the platform recognise repeat isolates from one patient without being able
to identify the patient. The derivation is deliberately expensive — that is
what makes it irreversible — and costs a few tens of milliseconds per patient.

It is one derivation per *patient*, not per isolate, and the answers are kept
in `linkage-keys.json` beside the salt. So the first prepare on a laboratory
with years of history has real work to do and says so, counting the patients as
it goes; every prepare after that derives only the patients the laboratory has
newly seen, and takes no noticeable time. The work runs off the thread that
draws the window, so the application stays usable throughout either way.

`linkage-keys.json` is local working state and is never transmitted. It
contains no patient identifier: each entry is a hash that cannot be computed
without the salt, against a key the platform already receives. Deleting it is
safe and costs only the time to derive the keys again. **The salt itself is
different** — `facility.amrss-salt` is the one file that must be backed up, as
below.

### What the uploader remembers it has already sent

Alongside it, `sent-records.txt` holds one line per record the platform has
accepted — a date, a hash identifying the record, and a hash of what it said —
which is how a prepare offers only what is new, and how a result corrected
since it was sent is recognised as a correction rather than a repeat. It grows by a line per record, so a laboratory
several years in has a large one; it is read once when a batch is prepared,
and nowhere else.

Lines are dropped only when the record behind them is outside the history the
facility contributes, set under Settings. That is the one case where dropping a
line is safe: such a record is skipped before the check that would consult it,
so it can never be offered again. A line is never dropped merely to keep the
file small — a hash that goes missing while its record is still in the
laboratory's files means that record is sent a second time, and the platform
counts a resend as a duplicate and holds the batch for review.

---

## Correcting a result that has already been sent

A result is identified by its patient, specimen and organism. None of those
change when a laboratory fixes a susceptibility reading, an age or a specimen
type in WHONET, so without a second check a correction is indistinguishable
from the same record arriving twice — and the platform would keep the figure it
was first given for good.

The uploader therefore records what each result said when it sent it. On the
next prepare, a record whose content differs from what was sent is included as
a **correction**, and the Upload screen says how many of them there are before
anything leaves the building.

- **The platform replaces, it does not overwrite.** The version it held is kept
  and marked as superseded, the correction is stored beside it as the next
  revision, and every figure that rested on the old value is recomputed. A
  national percentage that changes can be traced to the correction that changed
  it.
- **A correction is sent like a new result.** The platform keeps the record
  it replaces, so nothing is lost by sending it without a separate sign-off.
  Requiring one for every correction stopped automatic uploads entirely,
  because WHONET is corrected far more often than anyone signs anything.
- **A record nobody has touched is still skipped.** Only a change to what the
  record says makes it eligible to be sent again.
- **Records sent before 0.5.5 are refreshed once.** Their lines carry no
  content hash, so there is nothing to compare. A record among them that has an
  age is sent once more, under the platform's age groups, and is counted as a
  *refresh*, not as new; one with no age is left alone. After that refresh the
  line carries a content hash like any other.

The administrator reviewing the batch sees the correction too: it is reported
as `RECORD_AMENDED` on the batch's findings, and it is not counted toward the
duplicate rate that parks a batch for review.

---

## The facility's own details

The facility code, the name, the contact and the position are not settings on
this computer. They are the platform's register, and the uploader takes them
from the platform at every sign-in. Whatever was typed into Settings before
that first sign-in is replaced by the platform's answer.

That is not fussiness. The code on a batch has to be the code the account is
scoped to, or the platform refuses the whole batch — and because the field used
to be a free text box, an enrollment code (the long `AMRSS-…-…-…` one, which
only says *which server* to talk to) could be typed into it, after which every
upload from that computer was refused. The box is gone once an account scoped
to a facility has signed in, and the facility code is shown rather than typed.

### Proposing a correction

**Facility register → Propose a correction.** A laboratory may propose a new
name, contact person, contact email, contact telephone, latitude, longitude or
WHONET configuration version, and must say why. Nothing changes when the
request is sent.

The facility code is not on that list and never will be: it is the identity
every batch this laboratory has ever submitted is tied to, so it is issued when
the facility is enrolled and changed only by re-enrolment.

### Deciding on one

A district, regional or national administrator sees the queue — in this
application under **Facility register**, and in the browser console under
**Administration → Facility register changes**. Either shows the change field
by field, old value beside new, with the reason the laboratory gave.

Approving writes the values into the register and every uploader attached to
that laboratory takes them at its next sign-in. Rejecting requires a reason,
which the laboratory reads, and leaves the register as it was; the laboratory
can propose a corrected version. A laboratory can withdraw its own request
while it is still pending. Every decision is in the audit trail.

Where the register has moved since a request was sent — somebody enrolled a
correction by another route — the request is flagged as overtaken, because the
"before" column on screen is no longer what is in the register.

---

## Interpretation

No threshold is hardcoded. The breakpoint table is data the uploader loads, and
it is what every `S`, `I` and `R` on the computer is decided by.

**Settings → Breakpoints** asks one question: does this laboratory read zone
diameters, MICs, or both? A laboratory on an automated MIC panel has no disk
measurements at all, and showing it a table three-quarters full of zone
diameters — and a coverage figure computed over criteria it will never use — is
showing it someone else's laboratory. The answer governs which half of the table
opens first, what an import keeps, and what the coverage report counts.

The table itself is the **Breakpoints** module, not a settings panel: it is
reference material read while working, consulted far more often than it is
configured. It is laid out as the printed standard lays it out — one section per
organism group in M100's order, drug-class rules within each (`PENICILLINS`,
`β-LACTAM COMBINATION AGENTS`, `CEPHEMS`…), agents alphabetically under those,
and the thresholds written the way the standard writes them, `≥17 mm` and
`≤0.5`. Someone checking a row against the book is comparing like with like.

Zone diameters and MICs are shown one at a time, because they are separate
tables in the printed document too and putting them side by side is how a zone
gets read as a concentration.

**Every threshold is editable where it sits.** Click a value, type, press Enter.
The edit is checked against the whole criterion rather than the cell, so a
susceptible zone typed below the resistant one is refused there and then, with
the reason, and the old value comes back — the table on screen never shows a
threshold the software would not accept. **Add an antimicrobial** on any section
adds a row, pre-set to that organism group.

The table itself arrives five ways, and one of them is the answer for a
laboratory that has none:

- **Start from the blank CLSI layout** loads the *blueprint* — the printed
  table's shape with every threshold removed. Every organism group, every agent
  the standard prints against it, both methods where both are printed, the disk
  potencies, and not one number. It ships with every build because it carries
  nothing licensed, and it turns "AMRSS supplies no breakpoints" from a dead end
  into a form. Export it to Excel, fill it in beside your own copy of M100,
  import it back — or type straight into the page.

  A blank row is safe to hold: the engine selects on thresholds, so a row with
  none never matches and the measurement stays `PI`. What the page will not let
  it do is look like coverage, which is why the fill meter sits above the table
  and each organism group says how far it has got.

  **New edition…** carries the structure forward into the next year with every
  number blanked. A new edition is a new table rather than an edit to the old
  one: results already interpreted cite the version they were interpreted
  under, and editing a published edition in place would rewrite what past
  antibiograms mean.

- **Load the supplied CLSI table** uses the copy installed beside the
  application — CLSI M100 36th edition (2026), 707 criteria. The uploader also
  loads it by itself at start-up, but only when nothing at all is loaded: a
  bench with no table interprets nothing, and `PI` on every measurement is a
  worse default than the edition the programme publishes. Once a table is
  loaded, start-up never touches it again — replacing a table somebody chose
  would change what past measurements mean without anybody deciding to. See
  [`data/breakpoints/README.md`](../data/breakpoints/README.md) for what it
  covers, what it does not, and the licensing.
- **Sync from platform** pulls the table the platform is using
  (`GET /api/v1/breakpoints/active`), so both halves cite the same edition.
  This also runs once at each sign-in, and what it does then is decided before
  anything is written:

  | On sign-in | What happens |
  |---|---|
  | The platform has published a table | It is adopted; one table across the programme is the point of publishing one |
  | The platform has published nothing | What is loaded here stands, untouched |
  | This laboratory holds a breakpoint override | Its own table stands; the override is what the override is for |

  The middle row is why the table used to vanish: the sync wrote the
  platform's answer whatever it was, and on a deployment that had never
  published one that answer was empty.
- **Import a table** accepts either the template CSV
  (`data/breakpoints/clsi_m100.template.csv`) or the laboratory's own licensed
  **CLSI M100 workbook**, converted on the way in.
- **Type it in.** The loaded table is listed in full and is editable — add a
  criterion, correct a threshold, remove one.

**Export and import are the same file, in both formats.** The CSV round-trips,
and so does the Excel workbook: the export writes the columns the import reads,
and a filled-in workbook is recognised by its header rather than being sent to
the M100 converter — which is a lossy path and the wrong one for a file AMRSS
wrote itself. The workbook carries a second sheet saying which column is which
and which way round zones and MICs run.

**Who may edit it.** Breakpoints are set nationally, so that a susceptible
result at one laboratory means what it means at every other. The page is
read-only unless the account may change the table — because it holds national
authority, or because a superadmin has granted this facility an override,
recorded against the facility with a stated reason. The server decides and the
page says why.

### Converting a CLSI workbook

The workbook a laboratory holds is an extraction of a printed document, and
extractions are lossy in specific, repeatable ways. The converter is
conservative about every one of them, and reports what it dropped:

| What it does | Why |
|---|---|
| Completes a name the extraction cut in half — `Trimethoprim-` | M100 prints exactly one agent starting that way; plain trimethoprim is printed separately as `Trimethoprim (U)` |
| Keeps `(meningitis)`, `(oral)`, `(U)` as site and route qualifiers | *S. pneumoniae* prints three penicillin criteria differing only by site |
| Emits both agents of a row printed `Ertapenem or imipenem` | One set of thresholds is stated for both |
| Re-splits a row cut at the wrong character — `"µg ≥" \| "18" \| "– 15-17^"` | Same characters, same order, wrong cell boundaries. Accepted only if it yields exactly as many values as there are columns. Recovers gentamicin, tobramycin and amikacin against Enterobacterales |
| Drops a row whose S column opens with the wrong operator | A zone is `≥` susceptible and an MIC is `≤`; the wrong one means the columns are offset |
| Drops a row whose intermediate column is a bound, not a range | `I ≤2` is a susceptible value that has moved one column right |
| Drops a row with neither a susceptible nor a resistant bound | An intermediate band alone categorises nothing |
| Drops **both** rows where one heading covers two sub-groups | *Salmonella* and *Shigella* share a heading with different ciprofloxacin thresholds; keeping one would pick a threshold by row order |
| Keeps one copy of a page-break repeat, silently | Identical thresholds; nothing is in doubt |
| Passes over footnotes and reference lists in the agent column | Listing a hundred of them would bury the drops that matter |

Every kept criterion carries the printed cell in its comment — `Zone as printed:
S ≥17, I 14-16^, R ≤13` — so the transcription can be checked against the
published table at any time. Against the CLSI M100 Ed36 workbook this yields
**707 criteria across 15 organism groups and 95 agents, with 16 rows dropped and
named**, and the result passes the platform's own strict importer with no errors.
That output is what ships as `data/breakpoints/clsi_m100_ed36.csv`; what it does
*not* cover — cefoxitin and erythromycin for staphylococci among them — is
listed in [`data/breakpoints/README.md`](../data/breakpoints/README.md) and
pinned by a test, so a laboratory meets those gaps in a document rather than in
its antibiogram.

With no table loaded, measurements show as `PI` — measured, pending
interpretation. They are still uploaded, still counted as tested, and excluded
from susceptibility rates until a table resolves them. Nothing is guessed. A
category the laboratory recorded itself is always kept; where it disagrees with
the table, the disagreement is reported rather than resolved.

## Code mapping

There is one mapping screen: **Settings → Code mapping**. It lays every
WHONET header and code beside what the uploader does with it and what the
platform calls it, in three columns — **WHONET | AMRSS Uploader | AMRSS
Online** — with a status for each row.

The rows are kept apart by category, one tab each, so an organism can never be
mapped onto an antimicrobial:

| Category | What it holds |
|---|---|
| **Data headers** | Every column in the WHONET file, grouped as the platform groups them (patient, specimen, organism, result, context). Identifying columns are marked *kept local* and never leave the building. |
| **Organisms**, **Specimen types**, **Antimicrobials** | Every code the file uses, matched against the platform's dictionary. |
| **Sex**, **Care setting** | Every value the file uses, matched to the values the platform accepts. |
| **Age groups** | The platform's own groups, read from it. The uploader does not keep a copy of its own. |

**Everything is detected and mapped automatically.** When a file is chosen, and
every time WHONET writes a new code, the uploader matches each header, code and
value it has not seen against the platform's dictionary and the WHONET
defaults. A row it could not place is marked *Needs a decision*, with its best
suggestion one click away; the tab carries the count, and so does Settings.
Nothing it matched for itself is hidden: it is marked *Automatic*, and
*Recent automatic changes* lists what changed and when.

A facility whose WHONET was configured differently from the defaults is
handled the same way: different headers and codes are detected, not assumed.

**The platform is the source of the dictionary.** It is read at sign-in and
every ten minutes after, so a code the national programme adds is known at the
bench without a new installer. A superadmin edits it from the same screen —
*Add to AMRSS…*, *Edit online…*, *Retire* — and every uploader picks the
change up on its next sync. A laboratory cannot edit the dictionary; it maps
its own codes onto it.

For a WHONET configuration built up over years, or mappings that need a
microbiologist's eye, the whole book still exports as one workbook (one sheet
per category, each with an *(all codes)* sheet beside it) and comes back as one
workbook. Importing replaces the mappings for the categories the workbook
covers; a row naming a code AMRSS does not hold is reported back rather than
stored.

Accounts holding `mapping:review` also see **Laboratory proposals** here: the
facility codes laboratories have proposed, approved or rejected in place.

---

## The reporting threshold

Every percentage the uploader shows is withheld below a minimum number of
interpretable results, and that minimum is **the programme's, not the
facility's**. Settings states it; nothing there can change it.

This is deliberate. A laboratory withholding at twenty while the platform
withholds at thirty would read its own data differently from the way the
platform reads the same data — the same isolates, two different answers, with
nothing on either screen to explain the gap. The threshold is a surveillance
decision, taken once at national level and published as a methodology version,
and it governs every figure on the platform at the moment it is published,
whatever period the data covers.

How this machine learns it:

- Read from `GET /settings/thresholds` at **sign-in**, with the breakpoint table
  and the data headers — the one moment the software knows it has both a network
  and an authenticated account.
- Asked for again while the application is open, on the connectivity tick, once
  the cached copy is more than ten minutes old. A threshold published this
  morning is in force at the bench the same morning, without a restart. When the
  number has changed, every open screen recomputes.
- **Cached**, so a laboratory analysing its own data on a morning the line is
  down still reads it the way the platform does. Settings names the methodology
  version that set it and when this machine last heard.
- Until this installation has read it once, the installer's figure of 30 stands
  in, and Settings says so.

The facility still decides whether repeat isolates from the same patient are
counted — that is a reading of its own data, not a reporting rule — and the
checkbox for it remains in Settings.

---

## Working offline

Connectivity is intermittent in the settings this software is built for, so the
uploader does not stop when the link does.

- The indicator beside your name is **green online, red offline**, and the
  offline state sounds a periodic alert (switchable in Settings).
- Messages are written for the bench: *"AMRSS could not be reached just now.
  Ask your IT support if it continues."* The technical wording — the address,
  the status code, what to check — is one click away under **Details for IT
  support**, where it helps the person who can act on it and nobody else.
- **Offline sign-in** works for the account that last signed in online on this
  computer, checked against a scrypt verifier — never a stored password. It
  lapses after `offlineGraceDays` (30 by default) so an account closed centrally
  cannot keep working here forever.
- Everything local works offline: the grid, validation, corrections, all
  analysis. Only uploading needs the network, and the interface says so rather
  than failing at the last step.
- When the connection returns, an offline session upgrades itself silently and
  uploading resumes.

**Open web console** signs you into the browser as the same account, using a
ninety-second handoff code issued by the API. No second password.

---

## Automatic uploads

By default the uploader sends **as results are entered**. Each WHONET write
restarts a quiet period — two minutes by default — and once WHONET has been
quiet for that long, everything waiting is uploaded. Nobody signs anything off
and nobody presses a button.

Settings → Uploads can change this: a different quiet period, a clock
(hourly, every N hours, daily, weekly, monthly), or manual.

An automatic run checks what the send button checks, and sends only what
passed:

- not signed in, or offline — it waits, and goes when that changes;
- setup or a required header mapping incomplete;
- a record with a must-fix finding — that record stays back, the rest go.

A refusal is reported once, in the live upload window and as a notification,
not retried silently every minute. **Waiting to upload** everywhere in the
uploader counts only what the platform does not yet have in the form the bench
now holds: new results, corrections and refreshes. Records already on the
platform are never counted as waiting.

### Staying signed in

An unattended upload needs a session after a restart. The uploader keeps the
renewal token — never the password, never the short-lived access token —
encrypted by the operating system (DPAPI on Windows, the Keychain on macOS) in
`signin.bin`. Where the operating system offers no encryption, nothing is kept
and somebody signs in after each restart.

The kept sign-in ends when the account is deactivated, when the computer has
been offline for more than seven days, or when somebody signs out. The uploader
then notifies that it needs a person, and the tray icon says so.

---

## Running in the background

The uploader runs the way TransLis does: always on, in the notification area
(the hidden icons), unless somebody switches it off there.

- **Starts with the computer, hidden.** It is registered once as a login item,
  started with `--hidden`, and does not appear on the taskbar. If it needs a
  person — nobody has ever signed in here — it shows its window.
- **Left-click or double-click the icon** opens the **live upload** window:
  what is waiting, what has been uploaded today, when the last upload was, and
  a running feed of what the uploader is doing — results seen, uploads sent,
  uploads held back, connection lost and back.
- **Right-click** opens the menu: *Open live upload*, *Open AMRSS Uploader*,
  the platform it sends to, *Start when this computer starts*, and *Quit —
  stops uploading*.
- **Closing the window keeps it running.** So does *File → Close window*.
- **Quitting asks first.** *Quit — stops uploading* explains that results
  entered while it is closed are not uploaded until it starts again, with
  *Keep running* as the default.
- **Launching it from the desktop or Start menu** opens the full uploader.
- **One per computer.** A second launch hands over to the one already running.

Linux desktops each keep start-up entries somewhere different, so there the
setting is recorded and must be added to the desktop's own start-up
applications.

---

## The prompt in the corner

Running in the background is only half of it. The other half is that nobody
should have to go looking: when results have been entered and are waiting, the
uploader says so, where a desktop says everything else.

**When it appears.** The file watcher sees every WHONET write. Each one restarts
a quiet period — five minutes by default — and the prompt appears once that
period passes without another write. A bench entering twenty results therefore
gets one prompt after the last of them, not twenty. A reload somebody asked for
never raises it: a person already in front of the application does not need a
window telling them what they just did, and for the same reason the prompt
stays away while the uploader itself is the window in front. The exception is
start-up: a run the login item started raises whatever was entered while the
computer was off.

**What it offers.** The number waiting, the facility it would send as, and one
button:

- Nothing in the way — *Send now*. The same gate, the same batch, the same log
  entry as the Upload screen; there is no second, laxer path to transmission.
- Waiting only on the sign-off, with no must-fix finding outstanding — *Approve
  and send*. The figures being signed off are on the prompt, which is the point
  of taking the sign-off there at all.
- Anything else — a record to correct, an expired session, an incomplete
  mapping — the prompt says so and opens the uploader at the screen that can
  resolve it. A corner of the screen is not where a mapping gets fixed.

**If it is dismissed.** *Not now* is not a refusal. The results stay waiting and
the prompt returns on the reminder interval — hourly by default — until they
are sent or there is nothing left to send. It never takes focus, so a keystroke
meant for WHONET lands in WHONET.

With automatic uploads on, the prompt appears only when a person is needed —
to sign in, to finish a mapping, or because uploads are manual. With uploads
manual, Settings → Display & alerts → *Running in the background* carries
whether to offer at all, the quiet period, and the reminder interval; with
automatic uploads those settings are hidden, because nothing waits to be
offered. A reminder interval of zero reminds once and then waits for the next
entry.

---

## The surveillance map

The same map the browser console draws, and for the same reason the console
has one: a table of regions says which has the highest figure, and a map says
whether the high ones are next to each other.

**What it draws.** Outlines come from two files this installation ships —
`regions.json` and `districts.json`, projected once at authoring time into SVG
paths (ADR-0007). No tiles, no key, nothing fetched: the uploader runs offline,
and a tile request would tell a third party which district an official is
looking at. Colours, counts and alerts come from the platform's `/map`
endpoint, which has already applied this account's scope, the resistance bands
an administrator set and the reporting threshold beneath which a place is drawn
grey rather than green. Nothing on the screen is recomputed here.

**What it opens on.** Whatever the account may read. The national programme
opens on the country; a regional administrator opens inside their own region
and cannot zoom out past it; a laboratory scientist opens on their district
with their own bench ringed. The map refuses to go wider than the endpoint's
ceiling, which is belt and braces — the API already refuses the figures — but
"nothing" and "not allowed" look identical on a map and only one of them is
true.

**The two gestures.** Pointing at a place gives its figures: how many
laboratories are reporting out of how many enrolled, the alert phenotypes
behind its colour, and for a laboratory the interpreted split, the organisms
driving the figure and twelve months of it. A month too thin to report is drawn
as a gap in that line, never as a zero. Clicking a place goes into it: region,
then district, then back out with the arrow. The wheel and the two buttons zoom
freely within a level, and past a certain magnification over the whole country
the districts appear without entering a region first.

**A hollow pin** is a laboratory placed at its district's centre because nobody
has recorded where it is. It is drawn rather than dropped: a laboratory missing
from a map of laboratories reads as a laboratory that does not exist. A pin
that beats is receiving results now.

**It needs a connection.** The outlines are on the disk, but the figures are
the platform's, so offline the screen says so and sends you back to the work
this computer can still do.

The figures are asked for again every thirty seconds while the window is in
front, and not at all while it is behind another or in the tray. A place whose
figure moves under the reader is marked for a moment, so a map that changes
while somebody is reading it says which part of it did.

---

## Development

```bash
cd apps/uploader
npm install
npm run build      # main + renderer (compiled separately; see tsconfig.renderer.json)
npm test           # node --test over the compiled output
npm run dev        # build and launch Electron
npm run dist       # installers, signed when the certificates are in the environment
```

`better-sqlite3` is native, and Electron and Node need it built against different
ABIs. The scripts handle the switch — `dev` rebuilds it for Electron, `test`
rebuilds it for Node — so running one after the other works; `electron-builder`
rebuilds it for the packaged application itself. A
`NODE_MODULE_VERSION` mismatch means one of those steps was skipped.

The main process holds everything privileged — the WHONET file, the facility
salt, the session token, the password. The renderer runs with node integration
off and context isolation on, reaches the main process only through the channels
listed in `src/main/preload.ts`, and is served over a custom `amrss://` scheme so
it can be split into one module per screen. It is never given the salt, the
token or a linkage key.

| Path | What it is |
|---|---|
| `src/core/whonet.ts` | Reading the file: profile detection, one dataset every view reads. |
| `src/core/dictionary.ts` | WHONET codes, copied from the platform's canonical dictionary. |
| `src/core/interpret.ts` | Measurement → category, against the loaded breakpoint table. |
| `src/core/breakpoints.ts` | The table as a file and as an editable list: export, validation, edits. |
| `src/core/m100.ts` | Converting a licensed CLSI M100 workbook into criteria, conservatively. |
| `src/core/codebook.ts` | The code book: every code AMRSS holds, and the local codes mapped onto them. |
| `src/core/validation.ts` | The gate: must-fix and advisory findings. |
| `src/core/corrections.ts` | The overlay that fixes records without touching WHONET. |
| `src/core/analytics.ts` | Antibiogram, trends, sites, phenotypes — the platform's counting rules. |
| `src/core/deidentify.ts` | The allow-list. What leaves the building. |
| `src/core/xlsx.ts` | Workbook writer, no dependency. |
| `src/core/xlsx-read.ts` | Workbook reader, no dependency. |
| `src/core/session.ts` | Online and offline sign-in, connectivity probe, console handoff. |
| `src/core/schedule.ts` | When to send, and everything that must be true first. |
| `src/renderer/geography.ts` | The bundled boundaries, and the arithmetic that puts a laboratory on them. |
| `scripts/stage-renderer.mjs` | What `dist/renderer` is served out of, the boundary files included. |
