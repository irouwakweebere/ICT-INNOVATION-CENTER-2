# ICT Innovation Center — Content Management

**This is a separate website from the public site.**

| | Where | Port |
|---|-------|------|
| Public site | `../server.js` | 3000 |
| **This CMS** | `server.js` (here) | 4000 |

They are two applications that share one database. Neither imports the other,
and either can be restarted without touching the other.

## Run it

```bash
cd ict-cms
node server.js
```

Then open **http://localhost:4000**.

Requires Node.js 18.17 or later. No dependencies, no build step.

## Configure it

The CMS reads `.env` from its own folder first, then falls back to the shared
project file. You do not need to copy the same keys into both files. The search
order is:

1. `CMS_ENV_FILE`, if set in the process environment (an absolute path or a path relative to `ict-cms/`).
2. `ict-cms/.env` (see `.env.example`).
3. `ict-cms/.env.cms`.
4. `ICT/.env`, the public site's environment file.
5. `.env` in the repository root.

A nonempty process variable overrides files. CMS-specific values override shared
ones; empty placeholders are ignored so a lower-priority file can fill them.
A known public key in a secret-key slot is ignored in favor of a real server key.
The CMS reads only its own settings from shared files; it does not import
unrelated provider keys or other unrelated secrets. The public site never reads the CMS
files. If you use a custom file inside the repository, keep it in `.gitignore`.
Restart the CMS after changing its environment; the startup log reports
which files were found and which Supabase variable names were used, never their
values.

| Variable | What it does |
|----------|--------------|
| `SUPABASE_URL` | Supabase project URL. The same project the site uses; `SUPABASE_PROJECT_URL` and `NEXT_PUBLIC_SUPABASE_URL` are also accepted |
| `SUPABASE_SECRET_KEY` | Server-side `service_role` key; `SUPABASE_SERVICE_ROLE_KEY` and `SUPABASE_SERVICE_KEY` are also accepted. An anon/publishable key is not sufficient |
| `CMS_ENV_FILE` | Optional process-only override for a custom env file path |
| `CMS_PORT` | Port to listen on. Default `4000` |
| `ALLOW_IFRAME` | `1`. Set `0` to refuse being displayed in any frame at all |
| `SITE_URL` | Address of the public site, for the sidebar link |
| `WEBSITE_URL` | Website origin used by the server-to-server bridge; empty disables booking decisions and staff replies |
| `INTERNAL_BRIDGE_TOKEN` | Shared secret with `ICT/.env`; required when `WEBSITE_URL` is set, and never sent to a browser |
| `CMS_PUBLIC_URL` | Public origin of this CMS, used in password-reset links; use `http://localhost:4000` for local use |
| `CMS_ADMIN_EMAIL` | Email of the first editor account |
| `CMS_ADMIN_PASSWORD` | Its password, 10 characters or more |

The first account is created on the first start. Leave the password empty and
one is generated and printed once in the terminal; it is never written to disk.
The CMS auth views must only be accessible to `service_role`; apply
`../supabase/cms-auth-security.sql` to an existing database if that restriction
has not already been installed.

The EmailJS template must use `{{reset_link}}` as the password-reset URL (for
example, as the `href` of a reset button). If `CMS_PUBLIC_URL` is unset, the
CMS builds an absolute link from the incoming request origin.

## Who sees what

Accounts are scoped by the server, not just by the browser. Unit officers see
only their own unit. Administrators manage content, accounts, registrations,
and requests. The dedicated **director reviewer** can see every unit's requests,
student/staff submissions, staff responses, and activity, but is read-only
outside **Innovation**. Innovation is the sole editable/approvable exception.
Dean and HOD reviewers are read-only Portal reviewers. The Staff screen can
provision all of these roles; registration approval remains administrator-only.

| | A **unit officer** | An **administrator** | A **director reviewer** | A **Dean/HOD reviewer** |
|---|---|---|---|---|
| Lands on | Their own unit's request queue | **Approvals** | **Requests / Overview** | **Dean/Portal review** |
| Sees requests from | Their unit only; new facility and outside bookings wait for approval | Every unit, including unapproved bookings; Portal reports are read-only | Every unit, including responses and activity; read-only outside Innovation | Portal reports only, read-only |
| Tabs | **Requests** | Everything below | **Overview, Requests** | **Dean** |
| Approving / editing | Their own unit's ordinary requests; cannot approve meetings | Can manage content, accounts, registrations, and non-Portal requests; cannot mutate Portal tickets | Innovation requests and booking decisions only | Cannot approve or mutate anything |
| Content | Read-only | Edits it | Read-only | Read-only |
| Units, Training | Hidden | Edits them | Hidden | Hidden |
| Staff accounts | Hidden | Creates and manages them | Hidden | Hidden |

## The approval chain

Facility and outside bookings reach the Innovation Unit only after approval by an administrator or the director reviewer. The director reviewer can approve only Innovation bookings; every other unit is read-only for that role. Portal support tickets go directly to Portal editors; admin/Dean/HOD/director reviewer accounts can read them but cannot change status, reply, or use next-step actions. Other desks and Portal registration reviews go directly to their own queues. Account registrations are approved only by administrators.

```
visitor books / submits
        │
        ▼
   ┌─────────┐   director presses     ┌──────────┐
   │   new   │──────── Approve ───────▶│ approved │
   └─────────┘                        └──────────┘
        │                                   │
        │ director presses                  │ unit officer presses
        │ Decline                           │ Accept  →  Zoom creates the meeting
        ▼                                   ▼
    ┌──────────┐                      ┌──────────┐
    │ declined │◀───── Release ───────│ accepted │  (link held, not sent)
    └──────────┘                      └──────────┘
                                            │
                                            │ officer presses Send
                                            ▼
                                       ┌────────┐
                                       │  sent  │  client has the link
                                       └────────┘
```

The gate is enforced in the API, not the screen:

- A unit officer listing their queue never sees a facility or outside booking that is still `new`. Portal tickets are visible directly to Portal editors.
- Asking a held-back booking by its reference answers **404**, exactly as another unit's request would, so nothing is revealed about whether it exists.
- Portal next-step actions are authorized in the API for editors attached to `portal`; reviewer roles receive `403` on mutation routes even if they call them directly.
- `approve` is refused for unit officers. Administrators can approve any booking; the director reviewer can approve only Innovation bookings.

Nothing is emailed to the client when a booking is approved. The client hears
once, when the officer presses **Send** with the link in hand.

A Portal officer signing in sees the Portal queue and nothing else. If they
ask the server for another unit's queue, or guess the id of another unit's
request, they get `403` or `404` — the check is in the API, so a hand-written
request fares no better than the browser.

The one exception is content: a unit officer can read the site's text (so they
can see what the site says about their unit) but cannot change it, because the
wording is shared by the whole Center.

## What it does

- **Overview** — counts, by desk and by status, and whether the database is up
- **Requests** — every visitor submission: portal tickets, meeting bookings and
  the seven unit request forms. Directors can inspect all units read-only outside Innovation; authorised staff triage with a status and an internal note
- **Content** — the words on the public site: hero, units, contact, footer
- **Units** — the nine unit cards
- **Training** — course names, durations, and private internal fee metadata; public options show names only
- **Staff** — who can sign in, which unit they answer for, their password

## Creating staff logins

An administrator opens **Staff** and fills in a name, email, unit and first
password. That person can sign in immediately and lands on their unit's queue.

- **New password** — for when someone forgets theirs. It is shown to the admin
  once, and never again: only a hash is stored.

Every password field has an **eye** button. Press it to read what you are
typing and press it again to hide it. It works with the keyboard too: Tab to
it, then Enter or Space. The icon always shows what the press will do — an open
eye means "show", a crossed eye means "hide".
- **Disable** — stops the account signing in without deleting its history.
- **Administrator** checkbox — for the few people who need to see every unit.
  Leave it off for unit staff.

The first account, created on first start, is an administrator.

Saving content writes to the database. The public site reads it on its next
request, so a change appears there within a few seconds without either
application knowing about the other.

## Fixed branding and keyboard behavior

The official UNN wordmark is a fixed, non-interactive watermark in the public
site and every CMS view, including sign-in, open dialogs, and error pages. It
stays in place while content scrolls. Primary calls to action use UNN green
`#096C3A`. Tab to a link or button and press Enter for its normal action;
hovering alone never opens or activates anything.

## Files

```
server.js    HTTP, pages, assets, security headers, startup
api.js       every /api route; the only code that writes
db.js        the only file that talks to the database
auth.js      passwords, sessions, lockout
index.html   the app shell
style.css    the design
app.js       the client
```

## Read the main README

`../README.md` covers the database layout, the security model and how the two
applications fit together.
