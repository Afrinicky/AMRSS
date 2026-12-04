# Developer Runbook

## Prerequisites

- Docker (or a local PostgreSQL 16)
- Python 3.11+ with [uv](https://docs.astral.sh/uv/)
- Node 20+

## Full stack

```bash
make dev-up     # Postgres, API and web, with migrations and seed data
make dev-down   # stop, keeping the database volume
```

The dashboard is then at `http://localhost:3000` and the API at
`http://localhost:8000` (interactive docs at `/docs` outside production).

## Running each part on its own

```bash
make db-up      # Postgres only

# API
cd apps/api
uv sync --all-extras
uv run alembic upgrade head
uv run python -m amrss.seed
uv run uvicorn amrss.main:app --reload --port 8000

# Dashboard
cd apps/web
npm install
AMRSS_API_URL=http://localhost:8000 npm run dev

# Offline uploader
cd apps/uploader
npm install
npm run dev
```

## Demo accounts

Loaded by `make seed` in non-production environments only; the seed refuses to
run against `AMRSS_ENVIRONMENT=production`. Password for all: `AmrssDemo!2026`.

| Email | Role | Sees |
|---|---|---|
| `super.admin@amrss-demo.org` | Superadmin | Every region, including the National oversight screen. Creates blocks, publishes the national breakpoint table, administers every account |
| `clinician@amrss-demo.org` | Clinician | Antibiogram, trends, alerts for the district it sits in. Reads and filters only — contributes nothing. |
| `amr.admin@amrss-demo.org` | Regional AMR administrator | Full regional analytics, enrollment, alert configuration — within one block |
| `district.admin@amrss-demo.org` | District AMR administrator | One district (Tano North, three laboratories): its figures, its uploads, its accounts |
| `lab@amrss-demo.org` | Laboratory scientist | Reads its district; uploads and modifies for its own laboratory only |
| `facility.admin@amrss-demo.org` | Facility administrator | Own facility's reports; cannot upload or edit data |

`sysadmin@amrss-demo.org`, `steward@amrss-demo.org` and `auditor@amrss-demo.org`
were listed here until the `system_administrator`, `data_steward` and `auditor`
roles were retired. Their work is now held by the administrator tiers above, and
the audit trail is read by the national authority. None of the three is seeded,
and signing in as one will fail.

Signing in as the regional administrator, then as the district one, then as the
superadmin shows the same screens bounded three different ways. That is the
access-control model made visible rather than described, and it is worth doing
once before changing anything in `amrss/security/scope.py`. The overview names
the scope it computed — *District*, *Regional* or *National* resistance
overview — so which of the three you are reading is on the screen rather than
inferred from the figures.

The superadmin sees one screen the others do not: **National oversight**, first
under "More" in the browser console and first under "Surveillance platform" in
the uploader. It reports which regions are functioning — who reported this
week, who is overdue, whose quality attestations have lapsed — not a national
antibiogram; the overview already pools every region for a national account,
because its request carries no block. Both administrators get 404 for it.

Re-running the seed against a database that already holds the demo block does
not rebuild the dataset, but it does create any demo account that is missing —
so a deployment seeded before a role existed picks that account up rather than
having no way to reach the role at all.

The demo block deliberately contains conditions the platform must handle, not a
uniformly clean dataset: a facility with lapsed EQA (excluded from the verified
aggregate), an overdue facility, a facility enrolled but not yet contributing,
repeat isolates that deduplication collapses, and one organism-agent pair whose
susceptibility falls sharply in recent weeks so signal detection has a true
positive to find.

## Tests

```bash
make test                        # backend suite
cd apps/uploader && npm test     # de-identification and WHONET reader
cd apps/web && npm run typecheck
make lint                        # ruff, mypy, eslint, tsc
```

The backend suite includes two structural guards that will fail the build rather
than let an architectural commitment erode quietly:

- no region name may appear in application source (ADR-0002);
- no methodology value may be hardcoded in the analytics engine (ADR-0003).

## Simulating an upload without the desktop client

`apps/uploader` is the real path, but a batch is just gzipped JSON with a
checksum header, so the ingestion pipeline can be exercised directly:

```bash
curl -X POST http://localhost:8000/api/v1/ingestion/batches \
  -H "authorization: Bearer $TOKEN" \
  -H "content-type: application/octet-stream" \
  -H "x-amrss-checksum: $(sha256sum batch.json.gz | cut -d' ' -f1)" \
  --data-binary @batch.json.gz
```

Payload shape: `apps/api/amrss/ingestion/payload.py`.

## Database changes

```bash
make revision m="add facility contact"
make migrate
```

Migrations are reviewed as migrations and excluded from lint formatting.

## Before deploying to a real facility

1. **Validate the WHONET column profile against a real export.** The default
   profile in `apps/uploader/src/core/whonet.ts` follows common conventions and is
   a starting point for detection, not a verified mapping. The uploader refuses to
   proceed when a required field is unmapped, but a *wrongly* mapped column would
   read plausibly and be wrong — this is the single highest-risk assumption in the
   system and must be confirmed against a sample file.
2. **Resolve the open methodology questions** (`docs/STANDARDS.md`). Values are
   seeded as provisional and every statistic computed under one says so.
3. **Brief facilities on salt custody.** If a facility loses its salt file, its
   historical linkage keys cannot be regenerated and deduplication silently
   degrades. That irrecoverability is what makes the key irreversible; it is not a
   defect, but it does need an operational backup routine.
4. **Set `AMRSS_JWT_SECRET`.** The API refuses to start in production with the
   development default.
5. **Create the first superadmin from the host.** Nothing in the application can
   create one: appointing a superadmin is a role grant, and `outranks_or_equals`
   correctly refuses every lesser role — a regional administrator that could
   appoint one could promote itself. So the first one comes from a shell on the
   deployment:

   ```bash
   python -m amrss.cli create-user you@example.org "Your Name" superadmin
   ```

   It prompts twice for a password, never echoes it, and refuses anything under
   twelve characters, so the credential never reaches shell history or the
   process list. The account is audited with the operating-system user recorded
   as the actor. `python -m amrss.cli list-users` then shows every account with
   the scope that bounds it.

   Regional and district administrators are appointed from the console once a
   superadmin exists, or from the same command:

   ```bash
   python -m amrss.cli create-user r@example.org "Name" regional_amr_administrator --block AHA
   ```

   ```bash
   python -m amrss.cli create-user d@example.org "Name" district_amr_administrator --block AHA --district "Tano North"
   ```

6. **Create at least two accounts that can manage users.** The platform refuses
   to let the last one be deactivated or demoted, but a single administrator who
   is unreachable is still a single point of failure — a forgotten password then
   needs shell access to the database.
