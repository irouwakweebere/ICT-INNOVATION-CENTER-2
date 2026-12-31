# ICT Innovation Center

The website and request-intake service for the **ICT Innovation Center,
University of Nigeria, Nsukka**.

This repository holds **two separate applications** that share one database:

| | Folder | Port | What it is |
|---|--------|------|------------|
| **Public site** | `ICT/` | 3000 | What visitors see. Reads content, accepts requests. |
| **CMS** | `ICT/ict-cms/` | 4000 | What staff use. Edits content, answers requests. |

They are deployed, started, stopped and restarted independently. Neither one
imports the other. If the CMS is down, the public site serves exactly as it
did. The only thing they share is the database.

Built with plain HTML, CSS and JavaScript on the front end and a
dependency-free Node.js server on the back end. There is no build step, no
package manager and no framework — the whole system is the files in this
repository.

---

## What the site does

The Center runs **nine service units**. The website is the single front door to
all of them:

| # | Unit | What a visitor can do |
|---|------|-----------------------|
| 1 | Website Unit | **Request a UNN student email** (`/?page=website`), or contact the team about the university website |
| 2 | Webometrics Unit | **Ask for Google Scholar / ORCID help** (`/?page=webometrics`), or enquire about research visibility work |
| 3 | Customer Service | Ask for help with results and ICT services |
| 4 | Innovation Unit | Request a meeting (facility or on-site) · register for a UNN ID card |
| 5 | Training Unit | Compare courses and register for Basic Computer or Coding |
| 6 | Networking Unit | Report network and Wi-Fi issues |
| 7 | Hardware Unit | Request a repair assessment |
| 8 | Software Unit | Commission a website build |
| 9 | Portal Unit | Get UNN student-portal support |

Every request form is validated in the browser **and** on the server, then
written to the database or the honest local store. Email is sent only when a
delivery service is configured; otherwise the site says the request was stored,
not emailed. It appears in the CMS **Requests** queue, where authorised staff
answer it.

### Key interactions

- **Unit showcase** — a hierarchical grid (one large tile, then standard tiles)
  showing five units at a time. A single arrow sits under the grid; pressing it
  flips the cards to the remaining four units and reveals the reverse arrow on
  the opposite side.
- **Directional card flip** — cards turn edge-on in a staggered wave, right to
  left when moving forward and left to right when moving back. Honours
  `prefers-reduced-motion`.
- **Single-page navigation** — each unit is a real, linkable page
  (`/?page=portal`), with working back/forward buttons and per-page titles.
- **Accessible by default** — skip link, keyboard focus management, labelled
  form controls, live-region status messages, mobile menu with `aria-expanded`.

---

## Student portal service desk

The Portal Unit is not just a contact form. It runs a three-step workflow
(`/?page=portal`) so a portal problem is verified and submitted without a
public payment gate; it then lands in the CMS requests queue, where Portal
staff triage it and choose the next step. The CMS is described in
[Content management](#content-management-cms).

### Where the student records come from

The running portal reads the bundled **25,000-record synthetic roster** at
`test-roster/students.json` (or the JSON path in `STUDENT_RECORDS_FILE`). It is
not the UNN register; its `.invalid` email addresses and generic avatars are
non-operational, and those records cannot request registration or submit
complaints. The old Google Form
responses are no longer used. A single private real owner record can be added
via `PORTAL_OWNER_RECORD_FILE` or auto-loaded from `data/portal/my-student.json`;
a private photo is required only for face verification and complaints. See
[STUDENT-ROSTER.md](STUDENT-ROSTER.md) for setup and test steps.

### The student side

| Step | What happens |
|------|--------------|
| 1. Your details | The student types a **registration number** and their full name. The server finds the record and **compares the typed name with the name on file** — tolerant of surname-first order, letter case, extra spaces and a single typo, but strict about a different person. A mismatch stops the flow with a specific message. |
| 2. Choose issue | Eight issues are offered with labels and summaries only. Fees and account instructions stay private to staff. The confirmed student record (name, department, phone, email) is shown again so the student checks it before continuing. A verified university email and face check are required before a complaint can be submitted. **The page makes no promise about a visit** — that decision belongs to the Portal Unit. |
| 3. Your problem | The student submits a short description directly. No checkout, receipt, payment history, or paid status is shown. The ticket number and a request-received message are shown on screen. |

Nothing about the issue itself tells the student whether to travel. Portal
staff decide that per ticket in the CMS. They can save editable **Visit
required** or **Payment required** drafts without sending them, then explicitly
send a reviewed message to a valid student **@unn.edu.ng** address. Personal and
external addresses are refused. Students without a university address are
directed to the Website Unit’s email application. **Done** closes the ticket;
it does not imply that an email was sent. A staff message is not a receipt or
proof of payment.

### Where a ticket goes

A submitted ticket is written to the database and appears in the CMS under
**Requests**, tagged `portal`. Opening it shows the student's record, the issue,
the description, and every field the form collected. CMS-only starting
instructions are available to Portal staff, not to the public browser. Portal
editors can save drafts, explicitly send reviewed messages, and choose **Done**;
admin/Dean/HOD/director reviewer views are read-only. Changes and notes are
appended to the history.
Administrators can provision Portal editors and the read-only Dean, HOD, and
director reviewer accounts from the CMS Staff screen.

`resolved` / `visit` outcomes recorded by the old desk are mapped to `closed`
and `in-progress` respectively, so nothing depends on the desk existing.

## Innovation Unit meeting bookings

**Book a meeting with our facilities** and **Book a meeting with us outside** use
the same calendar and time-frame flow. A facility visitor chooses the Conference
Room or Hall first; the calendar then shows availability for that venue. An
outside visitor gives a meeting location instead. Both can select multiple dates,
with separate start and end times for each date. Meetings run 8:00 AM–6:00 PM,
with a 15-minute minimum and no other duration limit inside opening hours.

Already-booked periods appear on the selected day. Each chosen day's time frame
is checked against that venue's busy periods before submission, and the server
checks every day again when the request arrives. Edited per-day times are retained
while adding dates or changing months; changing venue clears the dates and their
times because the new room has a different calendar. Each bookable room is
reserved separately; outside meetings use an off-site schedule.

Facility and outside requests both enter the staff review queue without a
public payment gate. The website stores them as pending internally and mirrors
them as new CMS requests; staff approve them before the Innovation Unit accepts
them. Accepting reserves the requested time frames and creates a separate Zoom
meeting for each day, but **does not email the client**. The officer sends the
message and links only by pressing **Send**.

### Zoom scheduling

When the Innovation officer accepts a booking, the website schedules one Zoom
meeting per day on the configured account. The CMS shows the result, including
errors for individual days. Links remain with the booking until the officer
presses **Send**; acceptance alone never emails the client.

#### Connecting the account

Zoom cannot be driven from an email address alone. The account needs a
**Server-to-Server OAuth** app and a paid plan. Three values come out of it:

| Value | Where it comes from | Looks like |
|-------|--------------------|------------|
| `ZOOM_ACCOUNT_ID` | the app's **App Credentials** page | `qQQ9x8VvR…` |
| `ZOOM_CLIENT_ID` | the same page | `aBcDeFgHiJkL…` |
| `ZOOM_CLIENT_SECRET` | the same page | `xY9zW8vU7t…` |

Steps, once, as the account **owner or admin** of `ict.zoom1@unn.edu.ng`:

1. Sign in at <https://marketplace.zoom.us> with that account.
2. **Develop → Build App → Server-to-Server OAuth → Create.** Name it
   *ICT Innovation Center*.
3. **Scopes → Add Scopes**, add **`meeting:write:meeting:admin`**. (Older
   accounts show it as **`meeting:write:admin`**.) Read-only scopes are not
   needed — the app only creates meetings.
4. **Activation → Activate your app.** An inactive app returns `401` no matter
   how correct the credentials are.
5. Copy **Account ID**, **Client ID** and **Client Secret** from App Credentials.

Then put them in `.env` in the project folder (already git-ignored) and restart:

```bash
ZOOM_ACCOUNT="ict.zoom1@unn.edu.ng"
ZOOM_ACCOUNT_ID="…"
ZOOM_CLIENT_ID="…"
ZOOM_CLIENT_SECRET="…"
```

The same three can be exported as environment variables instead; `.env` is just
the version that survives a restart.

With those set, the startup banner reads *API connected, meetings are created on
Zoom*. Without them the booking is still recorded and the dashboard says so in
plain words — it never shows a button that cannot work, and it never claims a
meeting exists when it does not.

**Failure is explained, not swallowed.** A wrong secret, a missing scope, a
licence that cannot schedule, an unknown user, rate limiting and an unreachable
Zoom each produce a specific sentence on the card (for example *"The Zoom app is
not allowed to do this (code 4711). Add the meeting:write scope…"*), and the
message is stored on the booking so it survives a refresh. The officer can press
**Try Zoom again** after fixing the cause.

## Website Unit — student email creation

`/?page=website` (reachable from the Website Unit card) collects the full name,
gender, registration number, phone, department, faculty, level, programme,
purpose and notes. An optional **contact email** is for Website Unit replies
only; it is never accepted as a Portal reply address. The Website Unit creates
the mailbox and sends the sign-in details, so the student is not asked to invent
an address. The request appears on the **Website dashboard** as
`ICT-W-YYYY-NNNN`. Closing it drafts the “your UNN email is ready” email with the
address and the sign-in link.

If a legacy client supplies an account-to-create address, the server requires a
valid `@unn.edu.ng` address and refuses personal or external domains.

## Webometrics Unit — Scholar and ORCID help

`/?page=webometrics` is written for lecturers and researchers: create a Google
Scholar account, recover one, update a profile, set up or recover an ORCID iD,
fix a missing or misattributed publication, or anything else. A recovery or
update request **requires the profile link**, and the field turns required the
moment that option is chosen. Requests arrive on the **Webometrics dashboard**
as `ICT-WM-YYYY-NNNN`; closing one emails the lecturer the outcome.

### Nothing is lost

Tickets, bookings and unit requests are written to the database as they
happen, so a refresh or a server restart reloads the same list from the source
of truth. With no database configured they append to `data/*.ndjson` instead
and the latest line per id is replayed on boot, exactly as before.

### Payment removal

There is no public checkout, payment provider, payment ledger, webhook, or
provider-verification route. The old `/pay/:reference` path and the former
Portal payment API paths answer **404**. The public site does not collect card
numbers, expiry dates, CVVs, or payment references. Portal Visit and Payment
messages are editable CMS-only communication; they do not initiate a charge or
create a receipt.

---

## Quick start

Requires **Node.js 18.17 or newer**. There is nothing to install.

```bash
node server.js
```

Open <http://localhost:3000>.

### Running it

There is one way to run the site: **`node server.js`**, then open
<http://localhost:3000>.

The browser talks to that process for everything — student lookup, tickets,
and bookings. The staff CMS is a separate application. There is no second, in-browser mode:
a page opened as `file://` now says plainly that it cannot reach its server and
tells you to run `node server.js`. It does not invent records, tickets or
request numbers, and there is no demo badge to dismiss.

What works with **no configuration at all**:

- public pages and forms, including the portal steps;
- tickets, bookings and unit requests, saved to `data/`;
- the CMS sign-in page (database credentials are required to sign in).

What needs a key, and says so on screen until one is added:

| Feature | Without a key | With a key |
|---------|---------------|------------|
| Email | Notices are written to `data/submissions/`; the site says the notice was **stored**, not sent | Sent through Resend |
| Public Portal checkout | Removed; old payment routes return `404` | Removed; staff provide any instructions manually |
| Zoom meeting | The booking is held, the meeting is **not** created, and the CMS record says so | Meeting created on `ict.zoom1@unn.edu.ng` |
| Student records | 25,000 synthetic records for lookup demonstrations only; they cannot be registered or submit complaints | Real export via `STUDENT_RECORDS_FILE` |

The CMS shows the same thing on its **Overview** tab: the database label, and
whether it is answering.

The per-unit access codes are gone, along with the desk they opened. Sign-in to
the CMS uses a real account (see [Content management](#content-management-cms)).

### Run with email delivery

Create a `.env` file in this folder (it is already git-ignored):

```env
RESEND_API_KEY=re_xxxxxxxx
RESEND_FROM_EMAIL=website@your-verified-domain.com
INNOVATION_EMAIL=ict@unn.edu.ng
```

`RESEND_FROM_EMAIL` must be an address on a domain verified in
[Resend](https://resend.com). Restart the server; the console prints which
delivery channel is active.

### Run the CMS

The CMS is a second application with its own folder and its own settings.

```bash
cd ict-cms
node server.js          # → http://localhost:4000
```

On its first start it creates the account named in the CMS environment (the
CMS-specific file is optional if the shared project `.env` already has these
values):

```env
SUPABASE_URL=https://<project>.supabase.co
SUPABASE_SECRET_KEY=<service_role key>
CMS_PORT=4000
SITE_URL=http://localhost:3000
CMS_ADMIN_EMAIL=admin@unn.edu.ng
CMS_ADMIN_PASSWORD=ict_center_2026
```

Leave `CMS_ADMIN_PASSWORD` empty and the CMS generates one and prints it once —
it is never written to disk. `SITE_URL` only powers the "View the public site"
link.

The two processes are independent, so run them in two terminals:

```bash
node server.js            # public site   :3000
cd ict-cms && node server.js   # CMS      :4000
```

If the CMS has no database it still serves its sign-in page and says, in a
sentence, that there is nothing to manage.

---

## Configuration

All configuration is optional and read from the environment or a local `.env`.

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3000` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `NODE_ENV` | `development` | Set to `production` on a live server |
| `INNOVATION_EMAIL` | `ict@unn.edu.ng` | Inbox that receives every submission |
| `RESEND_API_KEY` | — | Resend API key |
| `RESEND_FROM_EMAIL` | — | Verified sender address |
| `EMAIL_MODE` | `auto` | `auto` (email, else local store) · `emailjs` (EmailJS only) · `resend` (email only) · `file` (local only) |
| `MAIL_FROM_NAME` | `ICT Innovation Center` | The sender name a client sees |
| `MAIL_FROM_EMAIL` | — | The Centre's own mailbox (`ictzoom@unn.edu.ng`). Used as reply-to and in the message footer, so mail never appears to come from a Zoom login |
| `MAIL_RECIPIENT_ALLOWLIST` | — | Addresses the mail plan can actually reach. A message to any other address is kept in `data/submissions/` with the reason and reported as **not** emailed. Empty means no local check |
| `MAIL_TEST_MODE` | — | `test` sends every message to `MAIL_TEST_RECIPIENT` instead, marked `[TEST — would go to …]`. Use it to check wording without spending EmailJS quota |
| `MAIL_TEST_RECIPIENT` | — | Where test copies go |
| `ALLOWED_ORIGINS` | — | Extra origins allowed to POST to the API, comma separated |
| `DATA_DIR` | `./data` | Where the local submission and portal stores live. These files are written **whether or not** a database is configured: they are how the site rebuilds its records after a restart |
| `CMS_URL` | — | Address of the staff CMS, used for the footer's **CMS** link. The link is hidden when unset, so no deployment points at somebody's `localhost` |
| `SUPABASE_URL` | — | Supabase project URL. With `SUPABASE_SECRET_KEY`, the site reads content from the database and writes requests to it |
| `SUPABASE_SECRET_KEY` | — | Supabase `service_role` key. `SUPABASE_SERVICE_ROLE_KEY` is also accepted. Server-side only; never sent to a browser |
| `ALLOW_IFRAME` | `1` | The page may be shown in a hosting preview pane. Set `0` to restore `X-Frame-Options: DENY` for a standalone deployment |
| `FRAME_ANCESTORS` | `https: http:` | CSP hosts allowed to frame the page, e.g. `https://*.e2b.app` |
| `ZOOM_ACCOUNT` | `ict.zoom1@unn.edu.ng` | The Zoom account meetings are created on |
| `ZOOM_ACCOUNT_ID` | — | Server-to-Server OAuth account ID (all three Zoom values are needed together) |
| `ZOOM_CLIENT_ID` | — | Server-to-Server OAuth client ID |
| `ZOOM_CLIENT_SECRET` | — | Server-to-Server OAuth client secret |
| `ZOOM_DURATION_MINUTES` | `240` | Length of the meeting created on Zoom |
| `ZOOM_LINK` | — | Optional join-link template; `{room}` and `{date}` are filled in |
| `STUDENT_RECORDS_FILE` | `test-roster/students.json` | JSON array of student records, including email and private photo path; see `STUDENT-ROSTER.md` |
| `PORTAL_OWNER_RECORD_FILE` | — | Private one-person record added to the synthetic roster for face testing |
| `PORTAL_FACE_PYTHON` | `python3` | Python executable with OpenCV and NumPy for server-side face comparison |
| `PUBLIC_SITE_URL` | — | Canonical public origin used for same-origin and proxy checks |
| `INTERNAL_BRIDGE_TOKEN` | — | Optional shared secret for the CMS server-to-server bridge; use the same value in `ict-cms/.env` and never send it to a browser |

### CMS configuration (`ict-cms/.env` or shared project `.env`)

The CMS checks `CMS_ENV_FILE` (if set in the process), `ict-cms/.env`,
`ict-cms/.env.cms`, `ICT/.env`, then the repository-root `.env`, in that order.
Nonempty process variables win; CMS-specific files override shared ones and
empty placeholders are ignored. The public site never reads CMS-specific files.
The CMS logs which files were found, never their values. Restart it after
changing configuration.

| Variable | Default | Description |
|----------|---------|-------------|
| `CMS_PORT` | `4000` | HTTP port for the CMS |
| `CMS_HOST` | `0.0.0.0` | Bind address |
| `SITE_URL` | `http://localhost:3000` | Address of the public site, used by the "View the public site" link |
| `SUPABASE_URL` | — | Same project as the site; `SUPABASE_PROJECT_URL` and `NEXT_PUBLIC_SUPABASE_URL` are also accepted |
| `SUPABASE_SECRET_KEY` | — | Server-side `service_role` key; `SUPABASE_SERVICE_ROLE_KEY` and `SUPABASE_SERVICE_KEY` are also accepted. An anon/publishable key cannot sign in |
| `CMS_ADMIN_EMAIL` | — | Email of the first editor account, created on first start |
| `CMS_ADMIN_PASSWORD` | generated, printed once | Password for that account (10 characters or more) |

---

## API

| Method | Route | Purpose |
|--------|-------|---------|
| `POST` | `/api/service-requests` | Contact, software, hardware, portal and training submissions |
| `POST` | `/api/meeting-requests` | Facility and on-site meeting requests |
| `POST` | `/api/unit-requests/website` | Student email (`@unn.edu.ng`) creation request → Website dashboard |
| `POST` | `/api/unit-requests/webometrics` | Google Scholar / ORCID request → Webometrics dashboard |
| `GET` | `/api/meetings/availability` | Bookable days and busy intervals: `?type=facility\|outside&venue=conference&days=120&from=YYYY-MM-DD`. Facility availability is filtered by venue; outside has its own calendar. |
| `POST` | `/api/meetings` | Book a slot for staff review; `409 SLOT_TAKEN` when another client already holds it |
| `GET` | `/api/health` | Readiness probe: status, delivery channel, database, request counts, and uptime |

Student portal:

| Method | Route | Purpose |
|--------|-------|---------|
| `POST` | `/api/portal/lookup` | Verify a registration number and typed name; returns the profile, masked contact fields, and issue list |
| `GET` | `/api/portal/issues` | Public issue labels and summaries only; fees and account details are private |
| `POST` | `/api/portal/face/challenge` | Start a one-time, three-frame front-facing camera check |
| `POST` | `/api/portal/face/frame` | Submit one camera frame per step; final step checks motion and identity server-side |
| `POST` | `/api/portal/face/pose` | Server-side YuNet landmark yaw feedback during inline automatic capture; no proof from this endpoint |
| `POST` | `/api/portal/face/verify` | Disabled (410); old photo upload cannot grant face proof |
| `POST` | `/api/portal/registrations` | Create a pending Portal-desk registration review for a record without verified university email |
| `POST` | `/api/portal/tickets` | Submit the ticket after identity/face verification; no payment is required |

The CMS exposes the same kind of commands on **its own server and port**. Every
route below answers `401` without a session cookie; none of them exists on the
public site:

```bash
curl http://localhost:4000/api/overview     # not http://localhost:3000/...
```

| Method | Route | Purpose |
|--------|-------|---------|
| `POST` | `/api/session` | `{email, password}` — sign in, sets the `ict_cms` cookie |
| `GET` | `/api/session` | Who am I, and is the database answering |
| `DELETE` | `/api/session` | Sign out |
| `GET` | `/api/overview` | Counts by status and desk, plus database state |
| `GET` | `/api/content` | Every content block |
| `PUT` | `/api/content/:key` | `{value}` / `{published}` / `{label}` / `{hint}` — update one block |
| `GET` | `/api/collections` | Units, services and courses in one call |
| `GET`/`PUT`/`DELETE` | `/api/units/:id` | One unit card: name, tagline, publication |
| `GET`/`PUT`/`DELETE` | `/api/services/:id` | One service: name, fee, publication |
| `GET`/`PUT`/`DELETE` | `/api/courses/:id` | One course: name, fee (naira), duration, publication |
| `GET` | `/api/requests?desk=&status=` | The queue, filtered |
| `GET` | `/api/requests/:id` | One request plus its history |
| `PATCH` | `/api/requests/:id` | `{status, note}` — triage it |

Legacy course metadata may retain private fee fields in the CMS, but the public
site renders course names only and does not use those fields for checkout.

Every response is JSON. A successful submission returns:

```json
{ "message": "Request sent.", "channel": "email", "reference": null }
```

`channel` is `email` or `file`, so the front end never claims an email was sent
when it was actually stored locally.

### Validation

Each request type has an explicit schema in the **Validation** section of
`server.js`: required fields, maximum lengths, allowed option values, email and
phone formats, and a check for control characters in free text. Invalid input
returns `400` with a human-readable `error`.

The dropdown option lists (`GENDER_OPTIONS`, `WEBSITE_TYPES`, `DEVICE_TYPES`,
`PORTAL_ISSUE_TYPES`) are defined once in `server.js` and copied verbatim into
`index.html`. They must stay identical — if they drift apart, visitors get
confusing rejections. This is enforced by a comment at both sites.

---

## Project files

```
ICT/
├── index.html     All public views: home, the nine unit pages, the student portal, meeting booking
├── styles.css     Design system, layout, responsive rules, animations
├── app.js         Router, unit carousel, mobile menu, form handling, booking calendar
├── server.js      Static file server + request-intake API (all back-end logic)
├── db.js          The only file that talks to the database
├── ict-cms/       THE CMS — a separate application, see below
│   ├── server.js      its own HTTP server, port 4000
│   ├── api.js         its /api routes
│   ├── db.js          its own copy of the database layer
│   ├── auth.js        passwords, sessions, lockout
│   ├── index.html     the app shell
│   ├── style.css      its own design
│   ├── app.js         its client
│   └── .env           its own settings
├── README.md      This file
├── assets/
│   ├── favicon.svg          Tab icon: the "ICT" mark, inline in the HTML too
│   └── apple-touch-icon.png 180px tile for phones and pinned tabs
├── .gitignore     Keeps .env, data/ and logs out of version control
├── .vscode/       Optional VS Code run task
├── image.png      Reference image for the unit grid layout
└── webapp_idea.md Original feature notes for the unit section
```

### The CMS — a separate application

The CMS is **not part of the public site**. It is its own website, in
`ict-cms/`, with its own server, port, configuration file, styles and assets.

```
ICT/server.js         ->  :3000   public site
ICT/ict-cms/server.js ->  :4000   CMS
```

Neither one requires the other. Start the CMS and the site keeps running;
stop the CMS and the site keeps running. There is no `/cms` route on the
public site at all — it answers `404`. What joins them is the database: the
site reads content and writes requests, the CMS edits that content and
answers those requests.

**Sign in** at `http://localhost:4000`. A Portal officer lands on the Portal
queue and cannot reach any other unit's requests. An administrator sees every
unit and manages content and accounts. The dedicated director reviewer can
inspect every unit's requests, responses, and activity, but is read-only outside
Innovation; Innovation is the only editable/approvable exception. The rule is
enforced in the API, not in the browser, so a hand-written request fares no
better than a click.

Accounts are created by an admin under **Staff**. The first one, made on first
start from `CMS_ADMIN_EMAIL` and `CMS_ADMIN_PASSWORD` (or a generated password
printed once), is an administrator. Passwords are scrypt hashes. Sessions are
32-byte tokens in an `HttpOnly`, `SameSite=Strict` cookie that slides for
twelve hours. Eight failed attempts from one address lock that address out for
fifteen minutes.

Password-reset links are available only to active CMS accounts. Pending staff
registrations must be approved by an administrator first; the reset form gives
the same response for pending and unknown addresses to protect account privacy.

**Two things live in it.**

1. **Content** — every edit the public site actually reads.
2. **Requests** — everything visitors submit, in one queue.

#### Content

Each block has a key, a plain-language label and a hint. Editing one writes to
the database, and the public site picks it up on its next request.

| Group | What it controls |
|-------|------------------|
| Site-wide | contact email, address line, footer tagline and credit |
| Home page | hero eyebrow, headline, intro and footnote; units heading and intro |
| Training page | training heading; course names are rendered without prices |

Line breaks typed into a block are kept as `<br>`. Values are HTML-escaped, so
a stray `<` in a headline cannot break the page.

**Units and Training** are edited as small forms: the nine unit cards (name and
tagline) and the courses (name and duration, with any legacy private metadata).
The public training form displays course names only.

The home page keeps its original wording in `index.html`. If the database is
off or unreachable, that wording is what visitors get — the page never renders
empty or half-substituted.

#### Requests

Portal tickets, meeting bookings and the website/webometrics/customer/training/
networking/hardware/software unit requests all land here with a desk label, a
status (`new`, `in-progress`, `closed`), the person's name and contact, and
every field their form collected.

Opening one shows those fields with readable labels, plus **history**: every
status change and note, with who did it and when. Staff set a status and write
an internal note — a note is for colleagues, never sent to the visitor.

Filters are two dropdowns: desk and status. The Overview tab counts them by
status and by desk, and says whether the database is answering.

#### Files

```
ict-cms/
├── server.js      HTTP, pages, assets, security headers, startup
├── api.js         every /api route, and the only code that writes
├── db.js          the only file that talks to the database
├── auth.js        passwords, sessions, lockout
├── index.html     the app shell
├── style.css      its own design, unrelated to the public site's
├── app.js         the client: all views and interactions
└── .env           database, port, first account
```

#### How the data is arranged

The CMS and the site share one Supabase project, but keep to themselves inside
it. Real tables live in a private schema, `ict`:

```
ict.content_blocks    editable text, by key
ict.units             the nine units
ict.services          services offered (present, not yet on the site)
ict.training_courses  courses and fees (fees stored in kobo)
ict.requests          one row per visitor request, with a JSON payload
ict.request_events    the history for each request
ict.cms_users         editor accounts (scrypt hashes)
```

The REST API cannot see a private schema, so `public.ict_*` **views** sit in
front of each table. They are granted to `service_role` only; `anon` and
`authenticated` are revoked, so a key in a browser cannot read a row. Only the
servers hold the service key, and the CMS's browser code talks to its own
server — never to Supabase.

Nothing in `public` outside those `ict_*` views was created or modified.

#### If the database is off

Both applications still run. The site serves the text in `index.html` and
writes submissions to `data/submissions/` as it did originally. The CMS says
the database is not answering rather than offering a password box that cannot
work. Each prints its own state in its own startup banner.

### How `server.js` is organised

The file is one unit of deployment, divided into nine labelled sections:

| Section | Contents |
|---------|----------|
| 1. Configuration | `.env` loading, settings, defaults |
| 2. HTTP helpers | JSON responses, body reading with limits, security headers, safe URL decoding, origin checks |
| 3. Validation | Option lists and one schema per request type |
| 4. Messages | Email subject, plain-text body and HTML body builders |
| 5. Delivery | Resend email, or the local JSONL store |
| 6. Rate limiting | Per-IP protection for the public forms and portal lookups |
| 7. Portal service desk | Student records and name matching, issue catalogue, ticket stores, meeting bookings, Zoom room reservations, and the writes that go to the database |
| 8. Static files | Allow-list serving of website files and the 404 page |
| 9. Router and startup | Request handling, logging, graceful shutdown |

### Request lifecycle

```
POST /api/service-requests
  → method check (405 for GET)
  → origin check (403 for cross-site)
  → rate limit (429 + Retry-After)
  → read JSON body, max 64 KB (413 if larger, 400 if malformed)
  → normalise legacy field names
  → validate against the schema (400 + human-readable error)
  → build the message (subject + text + escaped HTML)
  → deliver: Resend email, or append to data/submissions/YYYY-MM.ndjson
  → 200 { message, channel, reference }
```

---

## Security

- **Only website files are served.** `server.js`, `.env`, `.git/`, `data/`,
  `README.md`, `image.png` and `webapp_idea.md` are not reachable from the
  browser. Only an explicit allow-list (`index.html`, `styles.css`, `app.js`
  and an optional `assets/` folder) is public — everything else returns 404.
- **Secrets stay server-side.** Nothing is injected into the HTML.
- Request bodies are size-limited (64 KB) and strictly parsed as JSON.
- Submissions are rate limited per IP (12 per 10 minutes by default).
- Cross-site submissions are rejected; same-origin requests behind a reverse
  proxy are accepted via `X-Forwarded-Host`.
- All user input is HTML-escaped before it enters a notification email, which
  is sent with both a plain-text and an HTML part.
- The favicon is declared **twice**: first as an inline `data:` SVG and then as
  `assets/favicon.svg`. The inline copy is what shows in a sandboxed preview
  pane, which has no network access at all; the file copy serves the normal
  site and the `apple-touch-icon` PNG covers phones and pinned tabs.
- Security headers: CSP, `X-Content-Type-Options`, `Referrer-Policy`,
  `Permissions-Policy`, `Cross-Origin-Opener-Policy`. The page is frameable so a
  hosting preview can show it; `ALLOW_IFRAME=0` restores `X-Frame-Options: DENY`
  and `frame-ancestors 'none'` for a standalone deployment.
- **Dashboards work inside a preview pane.** A sandboxed iframe has an opaque
  origin, where the browser drops the session cookie and refuses `same-origin`
  fetches. Sign-in therefore also returns an opaque token, kept in memory and
  sent as `X-Desk-Session` (or `?token=` for the event stream); the cookie stays
  the primary proof everywhere else. The token is random, per-session, and dies
  with the session or on sign-out.
- Malformed URLs and path-traversal attempts return `400`/`404` instead of
  crashing the process.

---

## Open the page the right way (and what happens if you don’t)

The API and the pages live in the same Node process, so the simplest setup is:

```bash
node server.js          # then open http://localhost:3000
```

If you instead open `index.html` **straight from disk** (`file://…`) or through
a **static-only dev server** such as VS Code Live Server (`:5500`) or
`python -m http.server`, the HTML loads but `"/api/..."` no longer points at
Node. That is the classic “works locally, fails in the browser” trap: the page
is on port 5500, the API is on 3000, and nothing bridges them.

The code handles every case by itself:

1. On load, `app.js` asks its own origin for `/api/health`. If our server
   answers (`service: "ict-innovation-center"`), relative URLs are used.
2. A `file://` page has no server to talk to — it has no origin, so it could
   never hold a cookie session. The page says so plainly and asks you to run
   `node server.js`; it never invents data.
3. Any other port (Live Server, `python -m http.server`) switches to
   `http://<same hostname>:3000` and logs
   `[ICT] API not served from this origin; using …` in the console.
3. `server.js` allows **loopback origins on any port** (and `file://`, which
   arrives as `Origin: null`) **only while `NODE_ENV` is not production**, and
   answers the CORS preflight. In production the old strict same-origin rule
   stands: a cross-site POST still returns `403`, and the CMS cookie is
   `SameSite=Strict` either way.

So every way of opening the page reaches the server. Serving it from
`node server.js` is the only supported route: it is the only origin where the
CMS and the live site run against real stored data. If neither
the page's own origin nor `:3000` answers, the site says it could not reach its
server and stops — it does not switch itself into a fake mode.

## Troubleshooting

**“The website could not reach its server.”** The page loaded, but the API call
found nothing listening. Start the server (`node server.js`) and try again —
this is also what appears when a hosting proxy answers with its own error page
because the app process stopped. The portal shows this message instead of a
generic failure on purpose: it names the actual cause.

The page already handles this without a reload: a single dropped response is
retried quietly after 1.2 s, and if the server is really down the message comes
with a **Try again** button that repeats the failed lookup. An
`uncaughtException` handler also keeps the process alive through stray errors
so one bad request cannot take the site down mid-demonstration.

**“That name does not correspond with the name attached to this registration
number.”** The registration number exists but the typed name did not match the
record. This is deliberate — the server never reveals the name on file, so a
stranger cannot harvest student names by guessing registration numbers. Check
spelling, or use the registration number and name on the university-issued record.

**Stale data while testing.** Everything a submission or ticket writes lives in
`data/` (git-ignored). Delete that folder to start from zero.

---

## Deployment

Any Node host works (Railway, Render, Fly.io, a university VM behind nginx, …).

1. Set `NODE_ENV=production` and the environment variables above.
2. Start with `node server.js` (or keep it alive with `systemd`/`pm2`).
3. Point the reverse proxy at the server's port and keep TLS termination at the
   proxy. The server already trusts `X-Forwarded-Host` for origin checks.
4. Verify `GET /api/health` returns `{"status":"ok"}` and send one test request
   from the live site.

---

## Fixes and upgrades in this revision

The design, the nine units, the copy and the five-at-a-time unit grid are
unchanged. Everything below fixes defects or strengthens the existing system.

### Critical defects fixed

| # | Defect | Fix |
|---|--------|-----|
| 1 | **One malformed URL crashed the server.** `decodeURIComponent()` was called on the request path outside any try/catch, so `/%E0%A4%A` threw `URIError` and killed the Node process. | `safeDecodePathname()` returns `null` on bad encoding and the router answers `400`; the whole handler is wrapped in try/catch. |
| 2 | **`.env` was downloadable**, exposing `RESEND_API_KEY` — along with `server.js`, `.git/config` and other internal files. | Static serving uses an allow-list, so anything not part of the website answers 404. Path traversal is blocked in the same function. |
| 3 | **Every student-portal request failed.** The form posted `name="Email"` while the server expected `email`, *and* the dropdown offered six options that did not overlap the server's seven allowed values. | Field renamed (with a backwards-compatible alias for `Email`); the portal issue list is now the union of both lists; both sides share one source of truth. |
| 4 | **The Training form collected data and discarded it.** The submit handler only scrolled to a notice, and the Pay button was disabled, so the page had no working control at all. | Training registration is a real request type: validated on both sides and delivered like every other unit. Public course options contain names only; the Training Unit confirms any next steps separately. |
| 5 | **Unit grid overflowed on tablets and phones.** The wide-tile `grid-column` rules were never reset at smaller breakpoints because the override had lower CSS specificity. | Breakpoints rebuilt mobile-first; the wide tile only applies above 960px. Horizontal overflow is now 0px at 390px, 480px and 820px. |
| 6 | **No navigation on phones.** `.main-nav` was hidden below 680px with no replacement. | Menu button with `aria-expanded`/`aria-controls`, closes on Escape, outside click and resize. |
| 7 | **Accessibility defects.** A `<section>` sat outside `<main>`, `<label>` elements wrapped whole headlines, there was no skip link, page titles never changed, and "Back to top" was a dead anchor on every subpage. | Correct landmarks and heading order, labels wrap only their control, skip link added, `document.title` updates per view, "Back to top" is a real button. |
| 8 | **54 dead CSS rules** for components that no longer exist, plus a duplicated "skin" layer that re-declared every component. | Stylesheet consolidated into one system driven by CSS variables. |
| 9 | **`novalidate` defeated the JavaScript.** Forms had `novalidate` while the code called `reportValidity()`, so the browser never showed the visitor what was wrong. | `novalidate` removed; every form is validated by the browser, then by the server. |

### Portal desk defects found during testing

| # | Defect | Fix |
|---|--------|-----|
| 1 | **The old public payment flow is retired.** | There is no public payment provider, ledger, checkout, webhook, or verification route; Portal tickets are service requests only. |
| 2 | **The former checkout button did nothing.** It depended on an inline script that the site's Content-Security-Policy blocked. | The current Portal submits requests without checkout; staff manage any payment instruction. The old `/pay/:reference` route returns `404`. |
| 3 | **Resolved tickets appeared twice on the desk.** Resolution appends a new copy of the record to the ticket log; the reader loaded both copies, and double resolution sent the student two emails. | The log is collapsed by ticket id on load (last write wins), and resolving an already-resolved ticket returns `409` instead of emailing again. |
| 4 | **The step indicator claimed a payment step that did not exist** for free issues, and skipped a number before an issue was chosen. | The three steps are Your details, Choose issue and Your problem; There is no payment step between the second and third steps. |

### Innovation Unit round

| # | Change | Detail |
|---|--------|--------|
| 1 | **Meeting booking is a real booking** | The Innovation page offers *Book a meeting with us* and the ID card. The form now opens with a month calendar and time slots (one-hour at the time; four-hour blocks since the round below). |
| 2 | **No double-booking** | A slot is unique per section + date + time. Taken slots are drawn as *Taken* and cannot be selected; the server re-checks on submit and answers `409 SLOT_TAKEN`, and the calendar reloads. Declining releases the slot. |
| 3 | **Two desks, two codes** *(since removed)* | Each code opened exactly one section. The whole desk was removed in the CMS round below, which replaced it with one signed-in queue. |
| 4 | **Accept or decline, then email** | The CMS shows the date, time frame, venue and client. Acceptance creates Zoom rooms without emailing; sending links is a separate action. Outside bookings enter staff review without a public payment gate. |
| 5 | **Nothing is ever lost** | Bookings append to `data/meetings.ndjson` and replay on boot. The CMS reads the database and calls the public site's authenticated bridge for booking decisions. |
| 6 | **Staff communication, not checkout** | There is no public Portal or outside-booking payment flow. Visit and Payment messages are editable CMS drafts and never initiate a charge. |

### Nine unit dashboards round

| # | Change | Detail |
|---|--------|--------|
| 1 | **A dashboard per unit** | Portal, Innovation, Website, Webometrics, Customer Service, Training, Networking, Hardware, Software — nine tabs, nine codes, each refused (`403`) on every other unit's endpoints. |
| 2 | **Student email form** | `/?page=website` collects the record the Website officer needs, insists the address ends `@unn.edu.ng`, emails the unit and lands on the Website dashboard. |
| 3 | **Webometrics form** | `/?page=webometrics` for lecturers: create / recover / update a Google Scholar profile, ORCID, or a missing publication. Recovery needs the profile link. |
| 4 | **Four-hour meeting blocks** | 9am – 1pm or 10am – 2pm. The Zoom room is the shared resource, so a block taken once is taken for both sections. |
| 5 | **Accept reserves the Zoom room** | Accepting books the room and the block, records the reservation and shows it on the card. (Creating the actual Zoom meeting is the separate step added in the Zoom round below.) Decline frees it. |
| 6 | **`file://` no longer pretends** | Opening `index.html` from disk used to fall back to an in-browser demo. The demo layer is gone: a page with no server says it cannot reach one and asks you to run `node server.js`. |
| 7 | **Background refresh no longer loses work** | A half-written email survives the 20-second refresh on every dashboard, and the refresh holds off while one is open. |

### Zoom integration round

| # | Change | Detail |
|---|--------|--------|
| 1 | **Accept, then send** | Accepting creates a meeting on `ict.zoom1@unn.edu.ng` for each day but does not email the client; the officer presses **Send** separately once all links exist. |
| 2 | **A real Zoom call, not a label** | The server holds a Server-to-Server OAuth token, calls `POST /users/{account}/meetings`, and stores the meeting ID, passcode, join link and host start link on the booking. |
| 3 | **The join link is only emailed if Zoom made it** | A failed call sends nothing, shows the reason on the card and keeps it after a refresh. Pressing the button twice never creates a second meeting. |
| 4 | **Honest when unconfigured** | Without credentials the card says the booking is held but not on Zoom, and the button is disabled rather than failing on press. |
| 5 | **Every failure named** | Bad credentials, missing scope, scheduling not allowed, unknown user, rate limit and an unreachable Zoom each produce a specific sentence with the fix. |

### When the Centre emails a client

Exactly once, and only when the Unit sends it:

| Step | Who | Email? |
|------|-----|--------|
| Visitor books a facility block | — | **No.** The booking enters the staff review queue without a public payment flow |
| Administrator or Innovation director reviewer approves a booking | authorised approver | **No.** It moves into the Innovation Unit's queue |
| Unit accepts (Zoom created) | innovation | **No.** The link is held until the officer sends it |
| Unit presses **Send link** | innovation | **Yes** — one message to the client, with the join link |
| Decline with no note | any | **No** |
| Decline with a note | any | **Yes** — the note goes to the client |

Mail is for a message the Centre writes, not for every state change.

### CMS round (this revision)

| # | Change | Detail |
|---|--------|--------|
| 1 | **The staff desk is gone** | `/?page=staff`, its nine unit dashboards, the per-unit access codes and the SSE stream were deleted — server routes, front-end markup, styles and the footer link. `/?page=staff` now falls back to the home page, and `/api/staff/*` answers `404`. |
| 2 | **A CMS, as its own website** | `ict-cms/` is a second application with its own server, port (4000), settings and styles. It is not mounted on the public site: `/cms` answers `404` there, and stopping the CMS leaves the site untouched. |
| 3 | **A real database** | Content and requests live in Supabase, in a private `ict` schema behind `public.ict_*` views granted to `service_role` only. `anon` gets `401`. |
| 4 | **Content reaches the site** | The home page is rendered through the database values as it is served. The ETag covers the rendered bytes, so an edit is never masked by a cached 304. |
| 5 | **One write path** | Portal tickets, meeting bookings and all unit requests land in `ict.requests` with a desk label and a readable payload. The JSONL files under `DATA_DIR` are written first, in every configuration, and the database is the mirror — the site rebuilds its records from them on start, so a restart never loses a request the CMS is still showing. |
| 6 | **Editor accounts, not codes** | scrypt hashes, slip-free comparison, twelve-hour sliding sessions, `HttpOnly` + `SameSite=Strict` cookie, eight failures then a fifteen-minute lockout. |
| 7 | **Failures are stated, not hidden** | No database: the site serves `index.html` as written and the CMS says the database is down instead of showing a password box that cannot work. |

### Engineering upgrades

- **The site works before Resend is configured.** `EMAIL_MODE=auto` sends email
  when credentials exist and otherwise appends each submission to
  `data/submissions/`. The response and `/api/health` report which channel was
  used, so nothing is silently lost (previously a request simply returned 503).
- **Hardening.** 64 KB body limit, per-IP rate limiting with `Retry-After`,
  cross-site POST rejection, phone-format checks, HTML-escaped email templates
  with a plain-text alternative, and graceful shutdown on `SIGINT`/`SIGTERM`.
- **Front-end correctness.** A deterministic animation state machine
  (`idle → leaving → entering → settling`) replaces chained `setTimeout` calls;
  `prefers-reduced-motion` is honoured; double-clicks during a flip are blocked
  with `aria-busy`; the layout shift on successful submission is gone; and the
  last-page "next" arrow now disappears instead of staying clickable.
- **Navigation fixes.** The logo and "Back to home" return to the top of the
  homepage, while unit-level links jump to the services grid.

---

## Branding, watermark, and keyboard checks

The public site and CMS use the official UNN branding order and CTA green
`#096C3A`. The UNN wordmark is a fixed, pointer-transparent watermark in every
view, including open dialogs and error pages; it remains stationary while page
content scrolls. Tab to a link or button and press Enter to activate it. Hovering
alone does not open or activate anything.

## Still to be supplied by the Center

These are business integrations, not code defects:

- **Student records export** — the lookup uses the 25,000-record synthetic roster
  until verified records replace `STUDENT_RECORDS_FILE`. Dummies cannot submit
  complaints. See `STUDENT-ROSTER.md` for the private owner record and face setup.
- **Training registration** — course names are public and registrations are
  captured as service requests. The Training Unit confirms each place and
  communicates any next steps separately; the public site has no payment flow.
- **Verified Resend sender domain** — required before email delivery can be
  switched on in production. Add `RESEND_API_KEY` and set `RESEND_FROM_EMAIL`
  to an address on that domain.
- **Final contact details** — the public address is `ict@unn.edu.ng`; update if
  the Center publishes a different inbox or phone line. These are editable in
  the CMS under **Content → Site-wide**.
- **CMS editor accounts** — the first account is created from `.env`. Create
  further accounts the same way (set `CMS_ADMIN_EMAIL`/`CMS_ADMIN_PASSWORD`
  for the next person) or leave one shared account until accounts are assigned.
- **ID card link** — registration continues to the supplied
  `https://bit.ly/IDQR-UNN` page.

---

## License

Internal project of the ICT Innovation Center, University of Nigeria, Nsukka.
