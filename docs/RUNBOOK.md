# Darkview runbook

Operational procedure for the Darkview Tbilisi Observatory: how to bring it up, how to
take it down, what to check, and what to do when something is wrong.

**Read `docs/SAFETY.md` first.** This document assumes it.

> **Status.** The hardware is on site and being assembled; nothing has been run against
> it yet. Every procedure below has been exercised against `SimMount`, `SimCamera` and
> `SimFocuser`, and the real drivers against fakes of the Alpaca bridge and the ZWO SDK,
> only. Sections marked **[UNEXERCISED]** describe
> what the code will do against real hardware and have never been performed on a
> telescope. They are instructions, not evidence. DV-034 through DV-038 are what turn them
> into evidence.

## 1. What is running

Three processes, none of them interchangeable.

| Process | Where | Port | Command |
| --- | --- | --- | --- |
| API | cloud | 4000 | `npm run dev --workspace @darkview/api` |
| Realtime | cloud | 4001 | `npm run dev --workspace @darkview/realtime` |
| Observatory Agent | the observatory mini-PC | none | `agent/.venv/bin/python -m darkview_agent` |

The agent **listens on nothing**. It dials out to the realtime service and presents its
device token as `Authorization: Bearer`. If you are looking for the agent's port, there
isn't one, and that is the design.

The realtime service must be served from the **same host** as the web app, on a path — not
on a `realtime.` subdomain. The session cookie is `__Host-` prefixed in production, so the
browser sends it only to the host that set it.

## 2. Bringing the cloud up

```bash
npm install
npm run db:generate
npm run contracts:check      # must be green before anything else
npm run db:migrate
npm test
```

`contracts:check` failing means a generated artefact has drifted from
`contracts/openapi.yaml`. Regenerate with `npm run contracts:generate` and commit the
result. Never hand-edit a generated file.

### One migration needs a privilege the application role may not have

`db:migrate` runs `CREATE EXTENSION IF NOT EXISTS btree_gist` (DV-066). It is what
teaches GiST to compare a uuid by equality, and without it the constraint that stops two
customers holding one telescope at overlapping times cannot be created.

`btree_gist` is **not a trusted extension**, so on PostgreSQL 13 and later this statement
requires a superuser. CI's postgres service container runs as one and installs it in
passing; a managed production database whose application role is unprivileged does not.
**Have an administrator run it once, before the first deploy that carries this
migration:**

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;
```

The migration is written `IF NOT EXISTS`, so doing this ahead of time costs nothing and
the migration then passes straight through. If it is not done, `db:migrate` fails on that
statement and stops — which is the right failure: the alternative is a database that
migrated and silently double-books.

### Required environment

Both services refuse to start if any of these is missing. None has a default, and that is
deliberate — a permissive fallback silently disables the check it stands for.

| Variable | Service | Why it has no default |
| --- | --- | --- |
| `DATABASE_URL` | both | — |
| `AUTH_SECRET` | api | Signs sessions. ≥ 32 characters. |
| `APP_URL` | realtime | The only origin a mission-channel handshake may come from. A fallback would let any site open a subscription as a signed-in customer. |
| `STREAM_SIGNING_SECRET` | realtime | Signs live-view URLs (ADR-011). ≥ 32 characters. A known fallback is worse than no signing, because it looks like it works. |
| `REALTIME_INTERNAL_SECRET` | realtime (required), api | What the API presents on `/internal/*` to read live operator telemetry (ADR-017). ≥ 32 characters, the same value in both services, separate from every other secret. On the API it is optional together with `REALTIME_INTERNAL_URL` -- the realtime service's origin as the API reaches it -- and without both `GET /admin/observatories/{observatoryId}/state` answers 503. **The reverse proxy must not route `/internal/*` from the internet**; the secret is the control, and that is the second line. |
| `EMAIL_VERIFICATION_WEBHOOK_URL` / `_SECRET` | api | Where the verification email is delivered, signed in `x-darkview-signature`. Registration is refused unless this pair or the Resend pair below is set. |
| `RESEND_API_KEY` / `EMAIL_FROM` | api | The verification email sent through Resend's HTTP API (ADR-035), in the customer's locale. Optional, both or neither; when set it is used instead of the webhook, and either path is enough for registration. Neither, on `DARKVIEW_DEPLOYMENT=demo`, is ADR-049: a new address is verified at once and signed in; neither anywhere else is a 503. `EMAIL_FROM` is `address@domain` or `Name <address@domain>` on a domain Resend has verified. The same pair on realtime sends the notification emails (ADR-062). |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | api | Sign in with Google (ADR-048). A "Web application" OAuth client in Google Cloud whose authorised redirect URI is `APP_URL/api/auth/google/callback` (the demo: `https://stellar.astroman.ge/api/auth/google/callback`; development: `http://localhost:3000/api/auth/google/callback`). Optional, both or neither; unset, the Google button sends the visitor back to sign-in with `error=google`. The code is exchanged on the API; no Google script runs in the browser. |
| `DARKVIEW_DEPLOYMENT` | both | `production` (default) or `demo` (ADR-035). `demo` is a hosted build that takes no real money and commands no hardware: the sandbox payment provider and the sandbox renewal charger work although `NODE_ENV` is production, `POST /admin/observatories/{observatoryId}/mode` refuses REAL, and both services refuse to start while any observatory is in REAL mode, except the one named by `DARKVIEW_HARDWARE_TEST_OBSERVATORY_ID` (ADR-074). Cookies and every other production check are unchanged. **Unset it, or set `production`, for the real launch.** |
| `DARKVIEW_HARDWARE_TEST_OBSERVATORY_ID` | both | ADR-074. On a `demo` deployment, the one observatory that may be switched to REAL, so the real telescope is brought up beside the demo. Never bookable. Unset, a demo commands no hardware. Remove it with `DARKVIEW_DEPLOYMENT=demo` at the real launch. |
| `RESEND_API_KEY` / `EMAIL_FROM` | realtime | The notification emails sent through Resend's HTTP API, with the wording in `notifications/templates.ts`, in the customer's locale (ADR-062). Optional, both or neither; when set it is used instead of `NOTIFICATION_WEBHOOK_URL`. Neither: emails wait in the outbox. |
| `NOTIFICATION_WEBHOOK_URL` / `_SECRET` | realtime | Where customer emails are delivered, signed with HMAC-SHA256 in `x-darkview-signature` and deduplicated by `idempotency-key` (DV-064). Optional, both or neither: unset, emails are queued in `EmailNotification` and nothing is sent until they are set. |
| `VOUCHER_CODE_SECRET` | realtime (required), api | Derives gift voucher codes from voucher ids (DV-112). ≥ 32 characters, **the same value in both services**. Codes are never stored, so the realtime service writes each one into its email from this secret. On the API it is optional: unset, `POST /vouchers` answers 503. **Never rotate it while vouchers are unsent or unspent**: every outstanding code would stop matching, and an email under a different secret is retried and then fails rather than sent wrong. |
| `OPEN_METEO_API_KEY` | realtime | Open-Meteo's commercial key for viewing conditions (DV-110). Optional: unset, forecasts come from the keyless endpoint, which Open-Meteo licenses for **non-commercial use only**, and the service warns at start. Set it before selling slots. |
| `PAYMENT_PROVIDER` | api | `SANDBOX` or `BOG_IPAY` (ADR-073). Unset: SANDBOX where the sandbox is allowed (development, test, the demo), BOG_IPAY in production. Setting `BOG_IPAY` on the demo is the switch to real money. |
| `BOG_CLIENT_ID` / `BOG_SECRET_KEY` | api | Bank of Georgia merchant keys, the same merchant as astroman.ge (manager.bog.ge -> the application -> "For developers"). Unset with BOG_IPAY chosen, every sale is refused rather than opened against a payment that cannot be taken. Refunds are made in manager.bog.ge (ADR-073 §4). |
| `REGISTRY_URL` / `REGISTRY_PARTNER_KEY` | api | The star registry shared with astroman.ge (ADR-114): its `admin-ajax.php` URL and the partner key astroman.ge issued, sent as `X-Registry-Key`. Optional, both or neither: unset, `POST /stars` and `GET /stars/taken` answer 503 `STAR_REGISTRY_UNAVAILABLE`. A paid star name the registry did not register is `NEEDS_ATTENTION` with a `failureNote` and a `STAR_NAME_NEEDS_ATTENTION` audit row; an operator settles it (ADR-114 §5). |
| `VIEWING_CONDITIONS_MAX_AGE_MINUTES` | api | How old a stored forecast hour may be before `GET /observatories/{observatoryId}/conditions` reports it UNKNOWN (DV-110). Default 180, range 60–1440. Conditions are advisory and never set or clear a weather hold. |
| `S3_ENDPOINT` / `_REGION` / `_BUCKET` / `_ACCESS_KEY_ID` / `_SECRET_ACCESS_KEY` | both | Object storage (ADR-012). Both services refuse to start without them: a Collection whose every download is broken is worse than a server that says why it will not come up. |

`PAYMENT_SANDBOX_WEBHOOK_SECRET` is optional, and what it guards is the sandbox payment
provider's callbacks to `POST /payments/webhook` (DV-056). Unset, a sandbox callback is
refused rather than accepted unsigned. It is never read in production, where the
sandbox provider is refused before the secret is looked for, except on a
`DARKVIEW_DEPLOYMENT=demo` deployment (ADR-035), which needs it set; the real provider's
signing configuration arrives with merchant onboarding and is documented here when it
does.

`STREAM_SIGNING_SECRET` is separate from `AUTH_SECRET` on purpose: one signs sessions, the
other signs view-only URLs, and a key used for two jobs cannot be rotated for one of them.

`TRUSTED_PROXY_HOPS` does have a default -- zero -- and it is the cautious one: no address
in `X-Forwarded-For` is trusted, so rate limiting falls back to metering by account. **Set
it to the real number of proxies in front of the API before going live.** Left at zero the
per-address cap on new account creation is off, because keyed on the unattributed fallback
it would be a single bucket shared by every customer in the world. Count the proxies that
append to the header, not the hops the packet takes; if the number is wrong in the high
direction every request is unattributed, and in the low direction a caller can name their
own bucket.

Behind the hosted demo's front it stays at zero. The chain there is the browser, Fly's
proxy, Caddy on the machine, then Vercel in front of the API -- and Vercel rewrites
`X-Forwarded-For` to the address it saw, which is the Fly machine's. Every visitor
arrives as one address, so any positive value would put the whole demo in one bucket:
the eleventh registration anywhere would be refused for an hour, and one visitor's
failed sign-ins would lock out the rest. Zero meters by account instead. A front that
can name the client to the API is a decision for the real domain.

### Error reports (ADR-064)

Optional. `SENTRY_DSN` on the API (Vercel), on realtime and on the agent (Fly, or the
agent's own environment) sends unhandled errors, `console.error` in realtime and ERROR log
records in the agent to Sentry, scrubbed: no user, cookie, body, query string, email,
bearer value or token. `SENTRY_ENVIRONMENT` labels them; unset, the deployment name is
used. Unset `SENTRY_DSN` and nothing is sent. The Sentry account and its projects are the
maintainer's to create.

To check the wiring without an account, point `SENTRY_DSN` at a local listener such as
`http://public@127.0.0.1:8999/1` and force a failure; the event arrives there scrubbed.

### Seeding

`npm run db:seed` refuses to run unless `NODE_ENV=development`. It writes demo users, two
demo observatories and a device token for each, and the guard exists so an unset variable
cannot put fake telescope data into a real database. The tokens are printed when the seed
runs and are development-only. Running it again is safe: every row is upserted, and the
append-only credit ledger is only ever inserted into.

- **Demo accounts (#145).** `demo.observer@darkview.invalid`,
  `demo.operator@darkview.invalid` (OPERATOR) and `demo.viewer@darkview.invalid`, all with
  the password `darkview demo password` (`DEMO_ACCOUNT_PASSWORD`). Printed by the seed.
  Development only; a real database never has these accounts.
- **Simulator envelope (ADR-032, #147).** Both demo observatories get
  `maxAltitudeDegrees = SIMULATOR_MAX_ALTITUDE_DEGREES` recorded by
  `SIMULATOR — NOT A MEASUREMENT`, so a simulated mission can slew. The seed writes it only
  to a SIMULATED demo observatory; the API and realtime loaders, the admin envelope route,
  the switch to REAL, node approval and the agent all treat it as UNMEASURED anywhere else.
  It is not MAX_ALT_SAFE, and DV-034 still has to measure the real one.
- **Night-side simulator (#146).** `[DEMO] Stellar Night-side Simulator`
  (`DEMO_IDS.nightObservatory`, Mauna Kea, `Pacific/Honolulu`), with its own token
  `DEMO_NIGHT_AGENT_DEVICE_TOKEN` and availability over its whole local night. Its dark
  hours fall roughly 09:30–18:30 Tbilisi time. No safety rule is relaxed for it. Its agent
  needs `DARKVIEW_AGENT_SITE_LATITUDE=19.8207` and `DARKVIEW_AGENT_SITE_LONGITUDE=-155.4681`.

### Nothing is bookable until its node is APPROVED

Since DV-066 a customer books a telescope, and a telescope is bookable exactly when its
`ObservatoryNetworkNode` is `APPROVED` and names a primary telescope — **whatever its
kind, first-party included**. An observatory with no node, or with a node in `DRAFT`,
`UNDER_REVIEW` or `SUSPENDED`, is absent from `GET /observatories`, and `GET /slots` and
`POST /bookings` answer 404 for it.

The development seed writes an `APPROVED` `FIRST_PARTY` node, so a seeded database sells
slots. A real one does not until an operator approves the first-party node, and
`POST /admin/network/nodes/{nodeId}/approve` refuses without a measured `MAX_ALT_SAFE`.
**The first-party telescope therefore becomes sellable after DV-034, not before** — which
is the point at which it can deliver a real observation rather than a refused slew.

**No API creates a `FIRST_PARTY` node.** `POST /network/nodes` always writes `PARTNER`, on
purpose — a stranger must not be able to register themselves as Darkview. On a real
database the first-party node is written once by an operator, in `DRAFT`, and then goes
through submit and approve like any other. **[UNEXERCISED]** — no real database has needed
it yet.

If `GET /observatories` comes back empty on a deployment that should be selling, this is
the first thing to check.

### The hosted demo (ADR-035) — **[NOT YET LIVE]**

`stellar.astroman.ge`, a CNAME at the astroman.ge registrar to the Fly app. Nothing
else on astroman.ge is touched.

| Piece | Where | Notes |
| --- | --- | --- |
| Front | Fly app `stellar-demo`, `fra`, process group `front`: two always-on machines running Caddy alone, answering `/healthz` themselves, so the website and the API stay up while realtime restarts | `deploy/fly/`. Caddy routes `/ws/mission/*` and `/stream/mission/*` to realtime over the private network (`REALTIME_UPSTREAM`), `/api/*` (prefix stripped) to the API, everything else to the website; `/internal*` is 404 at the front, and `/ws/agent` never reaches realtime from outside |
| Realtime, two simulated agents | Same app, process group `app`: one always-on machine, no public port. No volume: a restart loses the agents' state stores, which ADR-047 covers | `start.sh`. Fly takes a failing machine out of rotation but never restarts it, so each group runs `watchdog.sh`: four failed `/healthz` probes, fifteen seconds apart, exit the machine, and `[[restart]] policy = "always"` brings it back. After the first deploy with two groups: `fly scale count front=2 app=1` |
| API | Vercel project `stellar-platform`, root `apps/api` | Same environment table as above, `DARKVIEW_DEPLOYMENT=demo` |
| Website | Vercel project `part-2-clients` (the clients repository) | `APP_URL`, `DARKVIEW_PLATFORM_API_URL`, `DARKVIEW_REALTIME_URL`, `DARKVIEW_STORAGE_ORIGIN` |
| Database | Prisma Postgres, `fra1`, connected to `stellar-platform` | `btree_gist` once, then `db:deploy` and the demo seed |
| Captures | Tigris bucket on the Fly org, private | `fly storage create` sets `AWS_*` secrets; `start.sh` maps them to `S3_*` |

Deploy the machine from the repository root:

```bash
fly deploy --config deploy/fly/fly.toml --dockerfile deploy/fly/Dockerfile .
```

Secrets go in with `fly secrets set` and `vercel env add`, never in `fly.toml`.
`VOUCHER_CODE_SECRET` and `REALTIME_INTERNAL_SECRET` hold the same value on Fly and on
the API. The machine also needs `DATABASE_URL`, `DEMO_AGENT_DEVICE_TOKEN` and
`DEMO_NIGHT_AGENT_DEVICE_TOKEN`.

**The seed's public values do not survive the first deploy.** The demo seed writes the
two agent device tokens and the demo accounts' password from constants in this
repository. After seeding a hosted database, rotate both device tokens through
`POST /admin/network/nodes/{nodeId}/device-token/rotate` (nodes `…0027` and `…0044`) and set the rotated values
as the Fly secrets, and change the demo operator's password. Until then anyone who reads
the source can connect an agent or sign in as the operator.

`REALTIME_INTERNAL_URL` is unset on the demo: the API cannot reach `/internal/*` through
the front, by design, so operator telemetry answers 503 there.

### The hardware test observatory (ADR-074)

The real telescope is brought up on its own observatory, beside the demo, which keeps
running on the simulator. Once, against the hosted database:

```sh
cd packages/db
DATABASE_URL=<hosted> npx tsx prisma/hardware-test-observatory.ts \
  --latitude <site, deg N> --longitude <site, deg E> --token-file <private path>
```

It prints the new observatory's id and writes `DARKVIEW_AGENT_DEVICE_TOKEN=...` to the
token file (mode 600); the token is never printed and only its hash is stored. Then set
`DARKVIEW_HARDWARE_TEST_OBSERVATORY_ID` to that id on the Vercel API project and as a Fly
secret, and redeploy both. The agent on the observatory's mini-PC dials
`wss://<front>/ws/agent` with that observatory id and token.

Run the script again with corrected `--latitude`/`--longitude` once the rooftop has been
surveyed; it changes nothing else. With `--token-file` it also replaces the token.

No customer can book it, so a mission on it is the operator's own (ADR-075): in the
operator console pick the test observatory, choose a target and a length under
*Test mission*, and open the room it links to. That writes a free CONFIRMED booking
starting now and its SCHEDULED mission; *Start* in the room is the customer's start, with
every safety check. With MAX_ALT_SAFE unmeasured every slew is refused, as it should be.

## 3. Bringing the observatory up

### Simulated — the default, and the only mode used in normal work

```bash
export DARKVIEW_AGENT_OBSERVATORY_ID=<uuid>
export DARKVIEW_AGENT_CLOUD_URL=wss://…/ws/agent
export DARKVIEW_AGENT_DEVICE_TOKEN=<token>
agent/.venv/bin/python -m darkview_agent
```

The agent refuses to start without those three. One that cannot reach the cloud cannot be
told to stop.

Expect this on a healthy start:

```
agent starting: driver_mode=SIMULATED attended=False
safety envelope: UNMEASURED — every slew will be refused with
  SAFETY_ENVELOPE_UNMEASURED until MAX_ALT_SAFE is measured
local state: ~/.darkview/agent-state.sqlite3
agent running; watchdog thread up
```

**The UNMEASURED warning is correct and expected.** It is not a misconfiguration to fix by
setting a number. See §5.

If site coordinates are unset you will also see a warning that the Sun's position cannot
be computed, and every slew will be refused. Also correct.

### Real hardware — **[UNEXERCISED]**

```bash
export DARKVIEW_AGENT_DRIVER_MODE=REAL
export DARKVIEW_AGENT_ATTENDED=1
```

Both, or the agent refuses to start. `ATTENDED` means an operator is **physically present
at the observatory**, watching the mount, able to cut power. It is not a configuration
convenience and must never be set in a service unit, a container image, a CI job or a
`.env` file that outlives the session.

No autonomous, scheduled or background session may command real hardware.

REAL builds `AlpacaMount` and `AlpacaFocuser` on the loopback Alpaca bridge, `ZwoCamera`
through the ZWO SDK, and `AstapSolver` for plate solving. It refuses to start — and never
falls back to the simulator — if the SDK path or the ASTAP path is unset or not a file,
or if the `zwoasi` binding is not installed. Set up the mini-PC first (next section).

### Observatory mini-PC setup (Windows) — **[UNEXERCISED]**

Once per machine, in this order. Nothing here moves the telescope until the last step,
and the last step is attended.

1. **Python 3.12** (64-bit, from python.org; tick "Add python.exe to PATH"). Then the
   agent and its hardware extra, from the repository checkout:

   ```powershell
   py -3.12 -m venv agent\.venv
   agent\.venv\Scripts\pip install -e "agent[hardware]"
   ```

   The `hardware` extra is `zwoasi==0.2.0`, ADR-001's default candidate for the SDK
   binding. It is **not yet confirmed** on the ASI585MC; DV-035 confirms it at first light
   before the README pins it.

2. **ASCOM Platform 7** (ascom-standards.org).

3. **The mount's ASCOM driver.** ADR-001 and `docs/architecture.md` name **CPWI** and its
   Celestron ASCOM driver (CPWI must be running and the mount aligned in it). The other
   option is Celestron's older **Unified** ASCOM driver, which talks to the NexStar+ hand
   controller directly. Which one is the maintainer's choice; record it here once made.
   Either way `check-devices` reports whether the driver offers `CanSlewAltAzAsync`,
   `CanPark`, `CanUnpark` and `CanSetTracking`. The agent needs all four.

4. **The focuser's ASCOM driver**, from its maker (e.g. ZWO EAF, Celestron focus motor).
   The focuser must be **absolute** — reporting a position. A relative-only focuser is
   refused by the agent and by `check-devices`. The agent turns the focuser's own
   temperature compensation off when it connects.

5. **ASCOM Remote** (the Alpaca server, from the ASCOM Initiative), serving the telescope
   as device 0 and the focuser as device 0 (or set the device numbers below). In its
   settings: **IP address `127.0.0.1`**, **port `11111`**. Never `0.0.0.0`, never a LAN
   address, no port forwarding, and Alpaca discovery off if offered. This bridge is the
   only listener `docs/ENGINEERING.md` allows at the observatory. The agent refuses any
   host that is not a literal loopback address.

6. **ZWO camera driver** (the "ASI Cameras driver" from zwoastro.com), and the **ZWO ASI
   SDK** for its library: `ASICamera2.dll` from the SDK's `lib\x64` folder. Its full path
   is `DARKVIEW_AGENT_ZWO_SDK_PATH`.

7. **ASTAP** (hnsky.org/astap.htm) and a star database. **D50** is the suggestion for an
   ASI585MC at 2032 mm (a field about 0.3° × 0.18°); it is a suggestion, not a tested
   choice. The executable (`astap_cli.exe` or `astap.exe`) is `DARKVIEW_AGENT_ASTAP_PATH`;
   if the database is not in ASTAP's own folder, set `DARKVIEW_AGENT_ASTAP_DATABASE_DIR`.

8. **The agent's settings.** Run `python -m darkview_agent setup` for the cloud
   credentials, then add the hardware paths to `~\.darkview\agent.env` (they may live in
   the file; `DRIVER_MODE` and `ATTENDED` never may):

   ```
   DARKVIEW_AGENT_ZWO_SDK_PATH=C:\…\ASICamera2.dll
   DARKVIEW_AGENT_ASTAP_PATH=C:\Program Files\astap\astap_cli.exe
   ```

   Re-running `setup` rewrites the file; add these lines again afterwards.
   The Alpaca host, port and device numbers default to `127.0.0.1`, `11111`, `0`, `0`.
   See the README's table for every setting.

9. **The order of first use.** Each step only after the one before it passes:

   1. `check-devices`, attended, in a PowerShell the operator opened at the telescope:

      ```powershell
      $env:DARKVIEW_AGENT_DRIVER_MODE = "REAL"
      $env:DARKVIEW_AGENT_ATTENDED = "1"
      agent\.venv\Scripts\python -m darkview_agent check-devices            # 1 s frame
      agent\.venv\Scripts\python -m darkview_agent check-devices --solve    # at night
      ```

      Read-only: it never moves the mount or the focuser and never contacts the cloud.
      It prints PASS or FAIL per step — bridge, mount capabilities and state, focuser,
      camera, one exposure (saved as FITS under `~\.darkview\device-check\`), and the
      solve when asked — and exits non-zero if any step failed. Options:
      `--exposure-seconds` (default 1, up to 60), `--gain` (default 0), `--solve`.
   2. **§5, the `MAX_ALT_SAFE` measurement**, by hand, power off.
   3. **The horizon mask and cable-wrap sectors** from the site compass survey.
   4. **The first attended mission**, with the operator at the mount and able to cut power.

### Dedicated Mac with the serial mount (ADR-076) — **[UNEXERCISED]**

For the hardware test observatory (ADR-074) on a MacBook: mount and focuser over the hand
controller's PL2303 cable, camera through the ZWO SDK, no ASCOM. Nothing here moves the
telescope until the attended run at the end.

1. **Python 3.12** and the agent with its hardware extra (zwoasi, pyserial):

   ```sh
   python3.12 -m venv agent/.venv
   agent/.venv/bin/pip install -e "agent[hardware]"
   ```

2. **PL2303 driver.** Install Prolific's macOS driver (PL2303 Serial from the App Store),
   allow it under System Settings → Privacy & Security, plug in the hand controller cable,
   and find the port with `ls /dev/cu.PL2303* /dev/cu.usbserial*`. Use the `cu.` device.
   Quit the `~/telescope` panel first: one program owns the port at a time.
3. **ZWO SDK.** `libASICamera2.dylib` from the ZWO ASI SDK's `lib/mac` folder (the panel
   keeps a copy at `~/telescope/libASICamera2.dylib`). Its path is
   `DARKVIEW_AGENT_ZWO_SDK_PATH`.
4. **ASTAP** for macOS (hnsky.org/astap.htm) and the D50 database. The command-line binary
   is `/Applications/ASTAP.app/Contents/MacOS/astap`; set `DARKVIEW_AGENT_ASTAP_PATH` to it,
   and `DARKVIEW_AGENT_ASTAP_DATABASE_DIR` if the database is elsewhere.
5. **Pointing model.** Align in the panel (centre a star, Sync; three or more points across
   the sky), then point the agent at the panel's file or a copy of it. Re-sync after the
   tripod moves or the mount is power-cycled.
6. **Settings.** `python -m darkview_agent setup` for the cloud credentials of the hardware
   test observatory (ADR-074), then add to `~/.darkview/agent.env`:

   ```
   DARKVIEW_AGENT_MOUNT_DRIVER=NEXSTAR_SERIAL
   DARKVIEW_AGENT_NEXSTAR_PORT=/dev/cu.PL2303G-USBtoUART110
   DARKVIEW_AGENT_NEXSTAR_MODEL_PATH=/Users/<you>/telescope/observatory.json
   DARKVIEW_AGENT_SITE_LATITUDE=<deg N>
   DARKVIEW_AGENT_SITE_LONGITUDE=<deg E>
   DARKVIEW_AGENT_ZWO_SDK_PATH=/Users/<you>/telescope/libASICamera2.dylib
   DARKVIEW_AGENT_ASTAP_PATH=/Applications/ASTAP.app/Contents/MacOS/astap
   ```

   The focus motor must have been calibrated from the hand controller; an uncalibrated one
   reports no limits and is refused. `check-devices` checks only the Alpaca path for now and
   will FAIL its bridge, mount and focuser steps on this Mac; its camera and solve steps
   still apply.
7. **Keep the Mac awake.** Power adapter in, lid open or an external display, and run the
   agent under `caffeinate -dims` so neither the display nor the system sleeps and USB stays
   powered.
8. **Starting it.** In a Terminal the operator opened at the telescope:

   ```sh
   export DARKVIEW_AGENT_DRIVER_MODE=REAL
   export DARKVIEW_AGENT_ATTENDED=1
   caffeinate -dims agent/.venv/bin/python -m darkview_agent
   ```

   **Not at login.** A launchd agent or login item may start the agent only in SIMULATED
   mode: REAL and ATTENDED are refused from a file, and must never go in a plist's
   `EnvironmentVariables`, for the same reason they are never in a Windows service. A
   LaunchAgent that keeps the Mac awake (`caffeinate -dims` alone, `RunAtLoad`) is fine.
9. **Order of first use** is as for the mini-PC: §5's MAX_ALT_SAFE measurement, the horizon
   survey, then the first attended mission through the operator console's *Test mission*
   on the hardware test observatory (ADR-075). The emergency stop is the person at the
   mount: Park, Ctrl-C (the agent parks on the way out), then the mount's power.

## 4. Bringing it down

```
Ctrl-C, or SIGTERM
```

The agent parks the mount on shutdown. A clean stop is still a stop, and the mount does
not know the difference between an operator pressing Ctrl-C and a crash.

The local state store is closed *after* the park, so an audit event the park writes still
has somewhere to go.

**Do not `kill -9` a running agent.** It skips the park. If you have already done it, see
§7.1.

## 5. Measuring `MAX_ALT_SAFE` — **[UNEXERCISED]**

This is DV-034 and it is a **blocking external dependency**, not engineering work. Until
it is done, both the cloud and the agent refuse every slew, and that refusal is the system
working correctly.

The measurement is read off the assembled optical train — the actual telescope, with the
actual camera and the actual dew shield fitted — by raising the altitude in five-degree
steps **with the power off** and watching the rear of the camera train against the fork
base. The value recorded is the last altitude with clearance, not the first with contact.

It is never calculated, never taken from a specification sheet, never copied from another
installation, and never guessed. Changing the camera, the focuser, the dew shield or the
dovetail invalidates it and it must be measured again.

Recording it requires its provenance — `setSafetyEnvelope` refuses a value without
`maxAltitudeMeasuredAt` and `maxAltitudeMeasuredBy`. A number with no measurer is
somebody's guess.

The full Q1–Q9 mount qualification, of which this is one step, belongs to DV-034 and its
acceptance criteria. It also needs the **site compass survey** that produces the horizon
mask, and the cable-wrap sectors, before a real mission is permitted.

## 6. Before and after a session

### Before — **[UNEXERCISED for the hardware rows]**

- [ ] `npm run contracts:check` green.
- [ ] Agent log shows `agent running; watchdog thread up`.
- [ ] Link is `ONLINE` — the agent is heartbeating and the cloud has welcomed it.
- [ ] Safety envelope present and `maxAltitudeDegrees` non-null.
- [ ] Site coordinates set; no Sun warning in the log.
- [ ] Sun is below `daylightLockSunAltitudeDegrees`.
- [ ] Mount is parked and the drive is free of obstruction.
- [ ] Dew shield, camera and cabling as they were when `MAX_ALT_SAFE` was measured.

### After

- [ ] Mission reached a terminal state, or was explicitly cancelled.
- [ ] Mount is parked.
- [ ] Agent log holds no unexplained `WATCHDOG_TRIGGERED` event.
- [ ] Any `REJECTED` ack carrying a `SAFETY_` reason is understood before the next session.

That last one matters. A cloud-approved command refused locally is the two-check design
working, but it also means the two sides disagreed about something, and the disagreement
is worth understanding.

## 7. When something is wrong

### 7.1 The mount is pointing somewhere it should not be

**[UNEXERCISED]** In order of preference:

1. **Send `PARK`.** It is never refused on safety-envelope grounds — Park is the answer to
   every unresolved condition and moves the mount to a known-safe position by definition.
2. **Stop the agent** (`Ctrl-C` / SIGTERM). It parks on shutdown.
3. **Wait out `linkDeadSeconds`.** Cut the link and the watchdog parks with no cloud
   involvement, including when the cloud has never been reachable.
4. **Cut power at the mount.** Last resort. It leaves the mount unparked and its position
   unknown, which means re-homing before the next session.

There is currently **no operator emergency-park button**. `Watchdog.operator_abort` has no
caller outside an `ABORT` command envelope, so an operator's stop today is a command sent
as the session owner, or option 2 or 3 above. DV-063 owes the operator console.

### 7.2 The agent will not start

| Log line | Cause | Fix |
| --- | --- | --- |
| `DARKVIEW_AGENT_DRIVER_MODE=REAL … ATTENDED is not set` | Real drivers requested with no operator present. | Be at the observatory, or use the simulator. Do not set `ATTENDED` to get past it. |
| `refusing to start: set DARKVIEW_AGENT_OBSERVATORY_ID, …` | Cannot dial out. | Supply all three. |
| `… is not a UUID` | Malformed observatory id. | It must match the record the device token belongs to. |
| `SITE_LATITUDE and SITE_LONGITUDE must be set together` | Half a position. | Both or neither. |

### 7.3 The agent starts but never comes online

```
link down (peer closed the connection); retrying in 1.0s
link down (peer closed the connection); retrying in 2.0s
…
watchdog: HEARTBEAT_LOST
watchdog: LINK_DEAD
```

Backoff doubles to a 60 s ceiling. The watchdog fires on schedule regardless, which is
correct — an observatory that booted into an outage still parks.

Check, in order: the realtime service is running; `DARKVIEW_AGENT_CLOUD_URL` ends in
`/ws/agent`; the observatory row has a `deviceTokenHash` (one without admits no agent);
the token matches; and the observatory is not already connected — the registry admits
exactly one link per observatory and closes the second with
`observatory already connected`.

A silent failure worth knowing about: if the agent's timestamps and the cloud's validators
disagree about spelling, **every message is refused at the parse step and the link never
reaches ONLINE**. This happened once — Python's `isoformat()` writes `+00:00` where the
generated Zod accepts only `Z`. `clock.py:wire_timestamp` is the fix, and
`test_wire_timestamps.py` is what keeps it fixed.

### 7.4 Every slew is refused

Two vocabularies, and it is worth knowing which you are looking at. Over HTTP the cloud
answers `409 SAFETY_REFUSED` and puts the specific rule in `details.rejectionReason`. Over
the agent link, the same rule arrives as a `REJECTED` ack whose `rejectionReason` is that
value. Read the `CommandRejectionReason` either way — it names the rule.

| Reason | Meaning |
| --- | --- |
| `SAFETY_ENVELOPE_UNMEASURED` | `MAX_ALT_SAFE` is null. §5. Not a bug. |
| `SAFETY_SUN_EXCLUSION` | Too close to the Sun — **or** site coordinates are unset, so the Sun cannot be computed. Both fail closed. |
| `SAFETY_DAYLIGHT_LOCK` | The Sun is up. The only overridable rule, attended only. |
| `SAFETY_ABOVE_MAX_ALTITUDE` | Past the measured clearance. |
| `SAFETY_HORIZON_MASK` | Below the surveyed horizon at that bearing. |
| `SAFETY_FORBIDDEN_AZIMUTH` | Inside a cable-wrap sector. |
| `SAFETY_NUDGE_LIMIT_EXCEEDED` | Cumulative nudge would leave the budget. The control re-centres. |
| `WEATHER_HOLD_ACTIVE` | An operator has the observatory closed. §7.9. Clear the hold, and nothing else will help. |

### 7.5 The watchdog fired

Every trigger writes `WATCHDOG_TRIGGERED` **before** touching a device, so the record
exists even if the process died mid-action. Read it: it carries the trigger, the detail,
and whether capture-stop and park were attempted.

| Trigger | Meaning |
| --- | --- |
| `HEARTBEAT_LOST` | Capture stopped, mount still tracking. Recovers on its own when the link returns. |
| `LINK_DEAD` | Mount parked. |
| `DEVICE_FAULT` | A driver raised. Capture stopped, mount parked. |
| `OPERATOR_ABORT` | An `ABORT` envelope arrived. |
| `WEATHER_UNSAFE` | An operator set a weather hold. Capture stopped, mount parked, and every command but `PARK` and `ABORT` is refused until the hold is cleared. |

**If `park_failure` is set, the mount did not park.** Treat it as a physical incident: go
to the observatory. The abort and the park are attempted independently, so a mount that
refused to abort may still have parked — the record says which.

### 7.6 The live view is blank

The customer holds a `MISSION_STREAM` URL and gets nothing. Every refusal on that path is
the same 404 by design, so diagnose from the service side, not the response:

1. Are frames arriving? A mission that has never produced one is offered no URL at all —
   `MISSION_STREAM` is sent only once a frame has actually arrived.
2. Has the mission reached a terminal state? Frames are released on mission end, on agent
   link loss, and after 30 s of silence.
3. Is `STREAM_SIGNING_SECRET` the same value the service started with? Rotating it
   invalidates every outstanding URL immediately.
4. Is the viewer still entitled? Entitlement is re-checked on **every** request, so an
   ended session or a withdrawn observer seat stops the stream on the next fetch rather
   than when the token lapses.

Frames live only in the memory of the realtime process holding the agent socket. A second
instance would not have them — see `docs/network-future.md`.

### 7.7 A mission is stuck and the observatory will not take another

`Mission_active_per_observatory_unique` is a partial unique index: one live mission per
observatory. A mission left in a live state holds the observatory shut against every later
booking.

This is intended, and the recovery is intended too. When the agent reconnects it reports
`resumeMissionId` from its local state store; the cloud resolves that mission and tells the
agent the session is revoked. If a mission is stuck with no agent to resume it, an operator
must move it to a terminal state — there is no automatic timeout, deliberately.

### 7.8 `prisma migrate deploy` fails on `Subscription."priceMinor"`

```
Database error code: 23502
ERROR: column "priceMinor" of relation "Subscription" contains null values
```

The ADR-022 migration adds `priceMinor` NOT NULL with no default, deliberately: the table
was frozen by ADR-003 and holds no rows, so a default would have invented a price for a
subscription somebody had. That holds for a fresh database and for CI, which migrates
before it seeds.

It does **not** hold for a developer database seeded before that migration: the demo seed
writes one `Subscription` row (`00000000-0000-4000-8000-000000000020`), and the column
cannot be added to it. Prisma rolls the migration back and then refuses every later one
until the failure is cleared.

The database is development-only, so the recovery is to rebuild it:

```
cd packages/db
npx prisma migrate reset          # drops, re-migrates and re-seeds
```

Do not mark the migration `--applied`: the columns it adds would be missing while the
history claimed otherwise. There is no production database, and this migration has never
been applied to one.

### 7.9 The sky closed

`POST /admin/observatories/{observatoryId}/weather-hold` with `holdActive: true` is the
whole procedure. In one transaction it parks the running mission, revokes its session,
records the hold and tells the agent, which then refuses everything but `PARK` and
`ABORT` until the hold is cleared — including after the link drops, and after the agent
restarts.

Two things worth knowing while you are doing it:

- **Setting a hold is never rate limited; clearing one is.** Whatever stops a telescope
  must not be something a limiter can delay. Putting one back under the sky waits its
  turn.
- **Clearing the hold resumes nothing.** The customer's session is gone and their mission
  is in `WEATHER_HOLD`. Rebooking or refunding is DV-111's path, not this one.

To check what the observatory itself believes, read its audit trail: the agent writes
`WEATHER_HOLD_SET` and `WEATHER_HOLD_CLEARED` locally, with the status and note the
operator gave.

## 8. Backup and disaster recovery

### What is backed up, and what is not

One PostgreSQL database holds everything the platform knows: accounts, bookings, missions,
captures, the audit trail and the measured safety envelope. `npm run backup` dumps it.

Three things are deliberately outside that dump.

| Not backed up | Why |
| --- | --- |
| The agent's local state store (`~/.darkview/agent-state.sqlite3`, ADR-010) | It is a crash-recovery journal, not a record. **It must never be copied between observatories** — it names that observatory's sessions, users and missions, and restoring one elsewhere would hand a machine another site's session identities. An agent that loses it reconnects and is told what is true. |
| Capture image bytes | They will live in object storage (ADR-012), which is not provisioned yet. Object storage has its own durability and its own restore path; when it exists, this section gains a row and the drill gains a step. |
| Secrets | `AUTH_SECRET`, `STREAM_SIGNING_SECRET` and the device tokens are not in the database and are not in the dump. They are restored from wherever they are held, and a restore is a reasonable moment to rotate them. |

### Taking one

```bash
npm run backup              # writes ./backups/<database>-<utc timestamp>.dump
npm run backup /some/path   # or somewhere else
```

It refuses rather than writes in three cases, and each refusal means there is no backup:
`pg_dump` older than the server (a dump from an older client can be silently incomplete);
an archive it cannot read back with `pg_restore --list`; and an archive holding no data
entry for the core tables, which is what a dump of an unmigrated database looks like.

`backups/` and `*.dump` are in `.gitignore`. A dump is real customer data.

### Restoring one

**This is the destructive one.** There is no default target, nothing is read from
`DATABASE_URL`, and the target database has to be typed out twice:

```bash
npm run restore -- \
  --from backups/darkview-2026-09-08T14-17-18-451Z.dump \
  --to postgresql://user:password@host:5432/darkview \
  --confirm darkview
```

`--confirm` must equal the database named in `--to`. The two disagreeing is the shape of a
restore aimed at the wrong database, so it refuses — before touching anything.

**Every session in the backup is revoked on restore.** A restored `Session` row is a live
cookie from a past moment: whoever held it then holds it again now, including anyone who
held one because the incident being recovered from handed it to them. Everyone signs in
again. `--keep-restored-sessions` opts out and must not be used while recovering from
anything that might have leaked a session.

Against production this is a maintainer action, taken deliberately, in a session where the
maintainer asked for it. Nothing here is automated.

### After a restore

1. **Check the observatory is not mid-mission.** A restored database can hold a mission in
   a live state that no agent is running. §7 covers a stuck mission; the recovery is the
   same and an operator must move it to a terminal state.
2. **Restart the realtime service.** It holds the agent link and the live-frame store in
   memory, and neither is in the dump.
3. **Expect the agent to reconcile itself.** It reconnects, reports `resumeMissionId` from
   its own store, and the cloud tells it what is true. Do not copy anything onto it.
4. **Confirm `MAX_ALT_SAFE`.** If the restored `SafetyEnvelope` is older than the last
   measurement, every slew is refused until it is re-recorded — which is the system
   working, not a fault to route around. Never seed a value to clear it.

### The drill

`apps/api/src/lib/backup/restore-drill.integration.test.ts` runs on every pull request. It
takes a real dump, restores it into a scratch database, and asserts that every table and
every index *definition* came back, that the three partial unique indexes still carry the
`WHERE` clauses that make them correctness rather than convention, that the data is there,
and that the sessions are not.

A restore procedure nobody has run is a document. This is the only reason to believe this
section.

### What has never been done — **[UNEXERCISED]**

Everything above is exercised against a local or CI PostgreSQL by the drill. **None of it
has been run against production infrastructure, because there is none yet.** No retention
policy, no off-site copy, no schedule, and no measured recovery time exist. Those are
decisions for the maintainer when hosting is chosen, and this section will be wrong until
they are made:

- **Where backups are kept.** A dump beside the database it came from survives a bad
  migration and not a lost machine.
- **How often, and how much loss is acceptable.** Nothing here says an RPO because nobody
  has chosen one.
- **How long a restore takes on real data.** The drill restores a nearly empty database in
  seconds. That number means nothing about a year of captures.

## 9. What is not in this runbook

- **Production deployment and migrations.** Never run either unless the maintainer asks
  explicitly, in that session.
- **The Q1–Q9 qualification in full.** DV-034 owns it.
- **Weather forecasting.** DV-110 stores a forecast; nothing sets or clears a hold from
  it. A hold is a person's judgement, taken through the operator console, and section 7
  covers what the observatory then does with it.
