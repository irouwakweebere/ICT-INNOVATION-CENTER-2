/* ==========================================================================
   api.js — the CMS's whole back end.
   --------------------------------------------------------------------------
   Two jobs, both against the database through db.js:

     1. CONTENT   — edit every word of the public site: hero, units, services,
                    training courses, contact details, footer.
     2. REQUESTS  — the queue of everything visitors submit (portal tickets,
                    meeting bookings, unit requests) with status changes,
                    internal notes and a full event trail.

   The pages are served by server.js; this file only answers /api/*.

     POST /api/session         sign in          DELETE  sign out
     GET  /api/session         who am I, and is the database up

     GET  /api/content         every block
     PUT  /api/content/:key    update one block

     GET  /api/collections     units, services and courses together
     GET/PUT  /api/units/:id   one unit
     GET/PUT  /api/courses/:id one course

     GET  /api/requests        the queue, filtered by desk and status
     GET  /api/requests/:id    one request + its history
     PATCH /api/requests/:id   status / note
     GET  /api/overview        counts for the dashboard
   ========================================================================== */

const db = require("./db");
const auth = require("./auth");
const bridge = require("./bridge");
const { portalNextStepTemplates } = require("./portal-messages");

/**
 * What the website says about its mail right now.
 *
 * Failure is not an error: an unreachable website simply means the officer sees
 * no warning, and the real send will report its own reason.
 */
async function describeMail() {
  try {
    const report = await bridge.health();
    const mail = report.mail || {};
    const ownAddress = String(mail.fromMailbox || "").toLowerCase();
    return {
      channel: mail.channel || "",
      fromMailbox: mail.fromMailbox || "",
      ownAddress,
      // SMTP sends from the Center's mailbox, so any address is reachable.
      reachesAnyone: Boolean(mail.smtp),
      testMode: Boolean(mail.testMode)
    };
  } catch {
    return null;
  }
}
const mail = require("./mail");

const MAX_JSON = 64 * 1024;
const ALLOWED_ROLES = new Set(["admin", "editor", "dean", "hod", "director"]);
const PORTAL_REVIEWER_ROLES = new Set(["dean", "hod", "director"]);

/* --- Small helpers -------------------------------------------------------- */

function json(response, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
    // Set by server.js for a request that arrived from a sandboxed pane, whose
    // opaque origin needs telling before the browser will let the page read
    // this answer. Empty for ordinary same-origin traffic.
    ...(response.corsHeaders || {}),
    ...headers
  });
  response.end(payload);
}

async function readJson(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_JSON) throw Object.assign(new Error("That request is too large."), { status: 413 });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    return parsed;
  } catch {
    throw Object.assign(new Error("Please send a valid JSON object."), { status: 400 });
  }
}

const str = (value, max = 4000) => String(value ?? "").slice(0, max);

function requireString(value, field, max = 4000) {
  const text = str(value, max).trim();
  if (!text) throw Object.assign(new Error(`${field} is required.`), { status: 400 });
  return text;
}

function validKey(value) {
  const key = String(value || "").trim();
  if (!/^[a-z0-9]+(\.[a-z0-9_]+)+$/i.test(key) || key.length > 80) {
    throw Object.assign(new Error("Keys look like hero.title or training.heading."), { status: 400 });
  }
  return key;
}

function validId(value, field) {
  const id = String(value || "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,40}$/.test(id)) {
    throw Object.assign(new Error(`${field} must be lowercase letters, numbers, - or _.`), { status: 400 });
  }
  return id;
}

function feeInNaira(value) {
  if (value === undefined || value === null || String(value).trim() === "") return 0;
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0) {
    throw Object.assign(new Error("Fee must be a non-negative number, in naira."), { status: 400 });
  }
  return amount;
}
const toKobo = (naira) => Math.round(feeInNaira(naira) * 100);
const fromKobo = (kobo) => Math.round(Number(kobo || 0)) / 100;
function publishedFlag(value) {
  if (value === undefined) return true;
  if (typeof value !== "boolean") throw Object.assign(new Error("Published must be true or false."), { status: 400 });
  return value;
}

function isSecure(request) {
  return String(request.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https";
}

/* --- Guard ---------------------------------------------------------------- */

/**
 * Every /cms/api route except sign-in needs a live session. Returns the
 * session, or writes the error and returns null.
 */
/**
 * The session for this request: from the cookie, or from an
 * `Authorization: Bearer <token>` header.
 *
 * The header exists for one real case. When the CMS runs inside a preview pane
 * the browser refuses to store cookies for it — not "does not send", refuses to
 * store — so a cookie-only session can never work there. Sign-in hands the
 * token to the page as well, and the page keeps it and presents it as a header.
 * Cookies remain the primary path: they are HttpOnly, so a script on the page
 * cannot read them.
 */
function bearerToken(request) {
  // `X-CMS-Session` is the header the client actually sends. It is deliberately
  // NOT `Authorization: Bearer`: a preview pane is served through a proxy that
  // uses that exact header for its own access token, and the proxy consumes it.
  // The request the CMS receives has no Authorization at all, so every call
  // after sign-in answered 401 and the page said "your session has ended" while
  // the session was perfectly alive. A header nothing else claims cannot be
  // swallowed that way.
  const own = String(request.headers["x-cms-session"] || "").trim();
  if (own) return own;

  // Keep accepting Bearer for a bearer-authenticated client (a script, curl)
  // and for any tab that signed in before this changed.
  const header = String(request.headers.authorization || "");
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

async function requireSession(request, response) {
  if (!db.dbEnabled()) {
    json(response, 503, {
      error: "No database is configured, so the CMS cannot sign anyone in.",
      hint: db.configurationProblem(),
      code: db.configurationCode()
    });
    return null;
  }
  const token = bearerToken(request);
  const session = token
    ? await auth.readSession(token)
    : await auth.sessionFromRequest(request);
  if (!session && token) {
    json(response, 401, { error: "Sign in to continue." });
    return null;
  }
  if (!session) {
    json(response, 401, { error: "Sign in to continue." });
    return null;
  }
  return session;
}

function requireAdmin(session) {
  if (session.role !== "admin") {
    throw Object.assign(new Error("Only an admin can do that."), { status: 403 });
  }
}

/**
 * Every account belongs to a unit. This is the single place that decides what
 * a signed-in person may touch:
 *
 *   admin   — every unit, and the site content
 *   editor  — their own unit's requests, and nothing else
 *
 * It is enforced on the server for every route, so a hand-written request from
 * a Portal officer's browser cannot read another unit's queue.
 */
function isAdmin(session) {
  return session.role === "admin";
}

/**
 * Portal tickets go straight to the Portal staff queue. Account registrations
 * are administrator-only. The director reviewer can approve Innovation bookings
 * but is read-only in every other unit.
 */
function isDirectorReviewer(session) {
  return Boolean(session && session.role === "director");
}

function isDirector(session) {
  // Administrators and the dedicated director reviewer may make Innovation
  // decisions; the reviewer remains read-only in every other unit.
  return isAdmin(session) || isDirectorReviewer(session);
}

function canViewAllUnits(session) {
  return isAdmin(session) || isDirectorReviewer(session);
}

const { canonicalDesk, deskNeedsApproval, hiddenFromDesk } = require("./request-policy");

// Existing installations use an editor attached to the Portal desk for Portal
// staff. Dean/HOD/director accounts are read-only reviewers, not action users.
function isPortalStaff(session) {
  return Boolean(session && session.role === "editor" && canonicalDesk(session.desk) === "portal");
}

function isPortalReviewer(session) {
  return Boolean(session && PORTAL_REVIEWER_ROLES.has(session.role));
}

function isPortalReadOnly(session) {
  // Administrators and reviewer roles cannot use Portal action controls. The
  // dedicated director reviewer still has the separate Innovation exception.
  return isAdmin(session) || isPortalReviewer(session);
}

function isPortalTicket(row) {
  return Boolean(row && row.kind === "portal-ticket" && canonicalDesk(row.desk) === "portal");
}

function assertDirectorMutationAllowed(session, row) {
  if (isDirectorReviewer(session) && canonicalDesk(row && row.desk) !== "innovation") {
    throw Object.assign(
      new Error("Director review is read-only outside the Innovation Unit. Innovation requests and booking decisions remain editable."),
      { status: 403, code: "DIRECTOR_READ_ONLY" }
    );
  }
}

function assertPortalMutationAllowed(session, row) {
  assertDirectorMutationAllowed(session, row);
  if (isPortalTicket(row) && isPortalReviewer(session)) {
    throw Object.assign(new Error("Dean/HOD/director review is read-only. Portal staff must use the action controls."), { status: 403 });
  }
  if (isPortalTicket(row) && !isPortalStaff(session)) {
    throw Object.assign(new Error("Only Portal staff can change or answer a Portal report."), { status: 403 });
  }
}

/** The desk a request is being asked for, checked against the session. */
function deskFor(session, requested) {
  if (canViewAllUnits(session)) {
    const desk = String(requested || "").trim();
    return desk ? canonicalDesk(desk) : null; // null means every desk
  }
  if (isPortalReviewer(session)) {
    const asked = String(requested || "").trim();
    if (asked && canonicalDesk(asked) !== "portal") {
      throw Object.assign(new Error("Dean/HOD/director review is limited to the Portal dashboard."), { status: 403 });
    }
    return "portal";
  }
  if (!session.desk) {
    throw Object.assign(
      new Error("Your account is not attached to a unit. Ask an admin to set one."),
      { status: 403 }
    );
  }
  const asked = String(requested || "").trim();
  if (asked && canonicalDesk(asked) !== canonicalDesk(session.desk)) {
    throw Object.assign(new Error("You can only see your own unit's requests."), { status: 403 });
  }
  return canonicalDesk(session.desk);
}

/** May this session see a request belonging to `desk`? */
function canReachDesk(session, desk) {
  if (canViewAllUnits(session)) return true;
  if (isPortalReviewer(session)) return canonicalDesk(desk) === "portal";
  return Boolean(session.desk) && canonicalDesk(session.desk) === canonicalDesk(desk);
}

/**
 * Content belongs to the whole site, so editing it is an admin job. A unit
 * officer reads it (to see what the site says) but does not rewrite it.
 */
function requireContentEditor(session) {
  requireAdmin(session);
}

/** What the browser is allowed to know about an account. */
function describeUser(user) {
  const reviewer = isPortalReviewer(user);
  const director = isDirectorReviewer(user);
  return {
    email: user.email,
    name: user.name,
    role: user.role,
    desk: user.desk || null,
    admin: user.role === "admin",
    director,
    allUnits: canViewAllUnits(user),
    canEditInnovation: isAdmin(user) || director,
    // These flags let the client render read-only details without duplicating
    // the server's authorization rules.
    portalStaff: isPortalStaff(user),
    portalReadOnly: isPortalReadOnly(user),
    readOnly: reviewer,
    landing: user.role === "admin" ? "approvals" : director ? "requests" : reviewer ? "dean" : "requests"
  };
}

/* --- Content -------------------------------------------------------------- */

async function listContent(response) {
  const blocks = await db.listContent();
  json(response, 200, {
    blocks: blocks.map((block) => ({
      key: block.key,
      page: block.page,
      label: block.label,
      hint: block.hint,
      kind: block.kind,
      value: block.value,
      published: block.published,
      updatedAt: block.updated_at,
      updatedBy: block.updated_by
    }))
  });
}

async function saveContent(request, response, session, key) {
  requireContentEditor(session);
  const body = await readJson(request);
  const patch = {};
  if (body.value !== undefined) patch.value = str(body.value, 20_000);
  if (body.label !== undefined) patch.label = requireString(body.label, "Label", 200);
  if (body.hint !== undefined) patch.hint = str(body.hint, 400);
  if (body.page !== undefined) patch.page = requireString(body.page, "Page", 40).toLowerCase();
  if (body.kind !== undefined) patch.kind = ["text", "textarea", "richtext"].includes(body.kind) ? body.kind : "text";
  if (body.published !== undefined) {
    if (typeof body.published !== "boolean") throw Object.assign(new Error("Published must be true or false."), { status: 400 });
    patch.published = body.published;
  }
  if (!Object.keys(patch).length) throw Object.assign(new Error("Nothing to update."), { status: 400 });

  const current = key ? (await db.listContent()).find((block) => block.key === key) : null;
  if (key && !current) throw Object.assign(new Error("That content block no longer exists."), { status: 404 });

  const block = {
    key: key || validKey(body.key),
    page: patch.page || (current && current.page) || "global",
    label: patch.label || (current && current.label) || block_key_summary(key || body.key),
    hint: patch.hint ?? (current ? current.hint : ""),
    kind: patch.kind || (current && current.kind) || "text",
    value: patch.value ?? (current ? current.value : ""),
    published: patch.published ?? (current ? current.published : true)
  };

  const rows = await db.upsertContent(block, session.email);
  contentChanged(block.key);
  json(response, 200, { block: rows[0], savedBy: session.email });
}

function block_key_summary(key) {
  return String(key || "Untitled").split(".").slice(-1)[0].replace(/[_-]/g, " ");
}

async function deleteContentBlock(response, session, key) {
  requireAdmin(session);
  await db.deleteContent(key);
  contentChanged(key);
  json(response, 200, { deleted: key });
}

/* --- Units, services, courses --------------------------------------------- */

async function listCollections(response) {
  const [units, services, courses] = await Promise.all([db.listUnits(), db.listServices(), db.listCourses()]);
  json(response, 200, {
    units: units.map((unit) => ({ ...unit, fee: null })),
    services: services.map((service) => ({ ...service, fee: fromKobo(service.fee_kobo) })),
    courses: courses.map((course) => ({ ...course, fee: fromKobo(course.fee_kobo) }))
  });
}

async function saveUnit(request, response, session, id) {
  requireContentEditor(session);
  const body = await readJson(request);
  const unitId = id || validId(body.id, "Unit id");
  const rows = await db.upsertUnit({
    id: unitId,
    name: requireString(body.name, "Unit name", 120),
    tagline: str(body.tagline, 300),
    description: str(body.description, 2000),
    sort_order: Number(body.sort_order ?? 0) || 0,
    published: publishedFlag(body.published)
  });
  contentChanged(`unit:${unitId}`);
  json(response, 200, { unit: rows[0] });
}

async function saveService(request, response, session, id) {
  requireContentEditor(session);
  const body = await readJson(request);
  const serviceId = id || validId(body.id, "Service id");
  const rows = await db.upsertService({
    id: serviceId,
    unit_id: body.unit_id ? validId(body.unit_id, "Unit id") : null,
    name: requireString(body.name, "Service name", 160),
    description: str(body.description, 2000),
    fee_kobo: toKobo(body.fee),
    cta_label: str(body.cta_label, 80),
    cta_href: str(body.cta_href, 300),
    sort_order: Number(body.sort_order ?? 0) || 0,
    published: publishedFlag(body.published)
  });
  contentChanged(`service:${serviceId}`);
  json(response, 200, { service: { ...rows[0], fee: fromKobo(rows[0].fee_kobo) } });
}

async function saveCourse(request, response, session, id) {
  requireContentEditor(session);
  const body = await readJson(request);
  const courseId = id || validId(body.id, "Course id");
  const rows = await db.upsertCourse({
    id: courseId,
    name: requireString(body.name, "Course name", 160),
    description: str(body.description, 2000),
    fee_kobo: toKobo(body.fee),
    duration: str(body.duration, 80),
    sort_order: Number(body.sort_order ?? 0) || 0,
    published: publishedFlag(body.published)
  });
  contentChanged(`course:${courseId}`);
  json(response, 200, { course: { ...rows[0], fee: fromKobo(rows[0].fee_kobo) } });
}

/**
 * Is the database answering? Cached for a minute so the sign-in screen can
 * say so without every page load paying for a dead network call.
 */
let reachability = { result: null, checkedAt: 0 };
const REACHABILITY_TTL_MS = 60_000;

async function databaseReachable() {
  if (!db.dbEnabled()) return { ok: false, reason: db.configurationProblem(), code: db.configurationCode() };
  const now = Date.now();
  if (reachability.result && now - reachability.checkedAt < REACHABILITY_TTL_MS) return reachability.result;
  const ping = await db.dbPing();
  const result = { ok: Boolean(ping.ok), reason: ping.ok ? "" : (ping.reason || "The database did not answer."), code: ping.ok ? "" : "UNREACHABLE" };
  reachability = { result, checkedAt: now };
  return result;
}

/* --- Requests ------------------------------------------------------------- */

const KIND_TITLES = {
  "portal-registration": "Student registration review",
  "portal-ticket": "Portal support ticket",
  "meeting-booking": "Meeting request",
  "unit-request:website": "Website Unit request",
  "unit-request:webometrics": "Webometrics request",
  "unit-request:metrics": "Webometrics request (legacy)",
  "unit-request:training": "Training request",
  "unit-request:networking": "Networking request",
  "unit-request:hardware": "Hardware request",
  "unit-request:software": "Software request",
  "unit-request:innovation": "Innovation request",
  "unit-request:customer": "Customer care request"
};

function summariseRequest(row) {
  const payload = row.payload || {};
  return {
    id: row.id,
    kind: row.kind,
    desk: row.desk,
    status: row.status,
    note: row.note,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    // The card needs a name and a one-line description without knowing the
    // shape of every kind of request.
    title:
      payload.issueLabel ||
      // A booking is known by what it is about (department — kind), not by the
      // section of the form it came from. The section is still shown under the
      // title as the room and the time frame.
      payload.title ||
      payload.meetingTypeLabel ||
      payload.label ||
      payload.subject ||
      payload.purpose ||
      payload.serviceLabel ||
      KIND_TITLES[row.kind] ||
      row.kind,
    // One answer to "does the director have to sign this off?", computed from
    // the same list the visibility gate uses, so the approvals screen and the
    // queue can never disagree.
    needsApproval: deskNeedsApproval(row.kind, row.desk, payload),
    who: payload.student && payload.student.fullName
      ? payload.student.fullName
      : payload.fullName || payload.name || "—",
    // Where a reply would go. A website request has no address until an officer
    // supplies one; `deliveryEmail` is that remembered destination.
    contact: payload.student && payload.student.email
      ? payload.student.email
      : payload.email || payload.personalEmail || payload.staffEmail || payload.deliveryEmail || payload.requestedEmail || "",
    payload
  };
}

async function listRequests(response, session, url) {
  // A unit officer gets their own desk whatever the query string says; only an
  // admin may ask for another unit, or for every unit.
  const desk = deskFor(session, url.searchParams.get("desk"));
  const status = url.searchParams.get("status") || undefined;
  let rows = await db.listRequests({ desk, status });

  // The approval gate. A unit officer sees only what the director has let
  // through, and only for the two desks that need a signature: a meeting
  // booking appears in Innovation's queue at "approved", a portal ticket at
  // "approved". Everything else reaches its desk immediately.
  if (!canViewAllUnits(session)) {
    rows = rows.filter((row) => visibleToDesk(session, row));
  }

  json(response, 200, {
    requests: rows.map(summariseRequest),
    scope: { desk, all: desk === null }
  });
}

/**
 * Has the director let this request through to the unit?
 *
 * Unit officers may only see what they are meant to act on. A meeting booking
 * still sitting at the director is not theirs to see yet, so it answers "not
 * found" — the same response as a request from another unit, which reveals
 * nothing about whether it exists.
 */
function visibleToDesk(session, row) {
  if (!row) return false;
  if (canViewAllUnits(session)) return true;
  if (!canReachDesk(session, row.desk)) return false;
  // Held back only where a signature is required. A customer-care or networking
  // request is the unit's own work from the moment it arrives.
  return !hiddenFromDesk(row);
}

async function getRequestDetail(response, session, id) {
  const row = await db.getRequest(id);
  // Answer as if it does not exist rather than confirm another unit has one,
  // and hold the approval gate for the same reason.
  if (!visibleToDesk(session, row)) {
    throw Object.assign(new Error("That request was not found."), { status: 404 });
  }
  const events = await db.listRequestEvents(id);
  const nextSteps = isPortalTicket(row) && isPortalStaff(session)
    ? portalNextStepTemplates(row)
    : null;
  json(response, 200, { request: summariseRequest(row), events, nextSteps });
}

// Review states an officer may set by hand. A booking carries two more that
// only the website can produce, because accepting one creates a Zoom meeting
// and emails the client — see decideBooking() below.
/**
 * Where a "somebody asked to join" notice goes: the director's alert address if
 * one is configured, otherwise the first administrator's own address, otherwise
 * the Centre's inbox. A notification is not worth failing a registration over,
 * but it is worth trying three sensible places before giving up.
 */
const SUPER_ADMIN_ALERT_TO = String(
  process.env.CMS_ALERT_EMAIL || process.env.CMS_ADMIN_EMAIL || "ict@unn.edu.ng"
).trim();

const REQUEST_STATUSES = new Set(["new", "in-progress", "closed"]);

/** A booking is the only kind of request with an accept/decline decision. */
function isBooking(row) {
  return row.kind === "meeting-booking";
}

function bookingZoomReady(payload) {
  const headline = Boolean(payload.zoomMeetingId && payload.zoomJoinUrl);
  if (Array.isArray(payload.days) && payload.days.length) {
    if (payload.days.length === 1 && !payload.days[0].zoomMeetingId && !payload.days[0].zoomJoinUrl && headline) return true;
    return payload.days.every((day) => day.zoomMeetingId && day.zoomJoinUrl);
  }
  return headline;
}

/**
 * A unit officer answers the person who submitted a desk request.
 *
 * The website owns the mail transport, so the CMS asks it to send and records
 * what it said. Nothing here emails a visitor as a side effect of anything else:
 * a reply leaves only when an officer typed one and pressed send.
 */
async function replyToRequest(request, response, session, id) {
  const body = await readJson(request);
  const row = await db.getRequest(id);
  if (!visibleToDesk(session, row)) {
    throw Object.assign(new Error("That request was not found."), { status: 404 });
  }
  assertPortalMutationAllowed(session, row);
  if (isBooking(row)) {
    throw Object.assign(
      new Error("A meeting booking is answered from its booking card, where the Zoom link lives."),
      { status: 409 }
    );
  }
  if (isPortalTicket(row)) {
    throw Object.assign(
      new Error("Use the Portal next-step editor for Visit required, Payment required, or Done."),
      { status: 409 }
    );
  }

  const message = str(body.message || "", 4000).trim();
  if (!message) {
    throw Object.assign(new Error("Type the message to send before sending it."), { status: 400 });
  }
  if (!bridge.bridgeConfigured()) {
    throw Object.assign(new Error(bridge.bridgeProblem()), { status: 503, code: "BRIDGE_CLOSED" });
  }

  // A student-email request carries no address, by design. The officer types
  // the destination on the first reply and the website remembers it.
  const typedTo = str(body.to || "", 200).trim();
  const portalRegistration = row.kind === "portal-registration";
  let replyTo = typedTo;
  if (portalRegistration) {
    const stored = row.payload || {};
    const candidates = [stored.requestedEmail, stored.email, stored.deliveryEmail, stored.student && stored.student.email, row.contact]
      .map((value) => str(value || "", 200).trim())
      .filter(Boolean);
    const candidate = typedTo || candidates.find(validPortalEmail) || candidates[0] || "";
    if (!candidate || !validPortalEmail(candidate)) {
      throw portalEmailRequired("A valid student @unn.edu.ng address is required before sending. Personal and external addresses are not accepted. If the student does not have one, apply through the Website Unit at /?page=website.", candidate ? 403 : 400);
    }
    // Forward the same validated fallback that was checked above. Otherwise a
    // stored UNN address could be replaced by a different website fallback.
    replyTo = candidate.toLowerCase();
  } else if (typedTo && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(typedTo)) {
    throw Object.assign(new Error("That address does not look right. Please check it."), { status: 400 });
  }

  let result;
  try {
    result = await bridge.replyToDeskRequest(id, { message, author: session.email, to: replyTo || undefined });
  } catch (error) {
    if (error instanceof bridge.BridgeError) {
      throw Object.assign(new Error(error.message), {
        status: error.status || 502,
        code: error.code,
        websiteUnitPath: error.websiteUnitPath
      });
    }
    throw error;
  }

  const reply = result.request || {};
  if (Array.isArray(reply.messages)) {
    const patch = { payload: { ...(row.payload || {}), messages: reply.messages } };
    if (typedTo && row.kind === "unit-request:website") patch.payload.deliveryEmail = typedTo;
    if (portalRegistration && replyTo) patch.payload.requestedEmail = replyTo;
    if (reply.status === "in-progress" || reply.status === "closed") patch.status = reply.status;
    if (row.kind === "portal-ticket" && row.status === "new") patch.status = "in-progress";
    await db.patchRequest(id, patch);
  }
  await db.addRequestEvent({
    requestId: id,
    kind: "reply",
    detail: `answered ${typedTo || summariseRequest(row).contact || "the client"}`,
    author: session.email
  });

  const fresh = await db.getRequest(id);
  json(response, 200, {
    request: summariseRequest(fresh || row),
    emailed: Boolean(result.emailed),
    channel: result.channel || null,
    deliveryError: result.deliveryError || (result.emailed ? "" : "Saved on the request, but not emailed.")
  });
}

function portalEmailRequired(message, status = 400) {
  return Object.assign(new Error(message), {
    status,
    code: "UNN_EMAIL_REQUIRED",
    websiteUnitPath: "/?page=website"
  });
}

/** The same strict address rule used by the public Portal server. */
function validPortalEmail(value) {
  const email = String(value || "").trim().toLowerCase();
  if (email.length > 160) return false;
  if (!/^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(email)) return false;
  return /^[a-z0-9._%+-]+@unn\.edu\.ng$/.test(email);
}

function portalRecipient(row, typedTo) {
  const typed = str(typedTo || "", 200).trim();
  const payload = row.payload || {};
  const candidates = [payload.requestedEmail, payload.email, payload.deliveryEmail, payload.student && payload.student.email, row.contact]
    .map((value) => str(value || "", 200).trim())
    .filter(Boolean);
  const candidate = typed || candidates.find(validPortalEmail) || candidates[0] || "";
  if (!candidate) {
    throw portalEmailRequired("A valid student @unn.edu.ng address is required before sending. If the student does not have one, apply through the Website Unit at /?page=website.");
  }
  if (!validPortalEmail(candidate)) {
    if (typed && !/^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(typed)) {
      throw portalEmailRequired("Enter a valid student email address. Personal and external addresses are not accepted for Portal replies.");
    }
    throw portalEmailRequired("Portal replies require a valid @unn.edu.ng address. Personal and external addresses are not accepted. Ask the student to apply through the Website Unit at /?page=website.", 403);
  }
  return candidate.toLowerCase();
}

function portalNextStepMode(body, action) {
  const mode = String(body.mode || "").trim().toLowerCase();
  if (body.saveDraft === true && body.send === true) {
    throw Object.assign(new Error("Choose either Save draft or Send message, not both."), { status: 400 });
  }
  if (body.saveDraft === true || mode === "draft") return "draft";
  if (body.send === true || mode === "send") return "send";
  if (action === "done" && (body.close === true || mode === "done" || mode === "close")) return "close";
  if (body.close === true) {
    throw Object.assign(new Error("Done can only close a Portal ticket."), { status: 400 });
  }
  if (mode) throw Object.assign(new Error("Choose draft, send, or Done."), { status: 400 });
  // Done without a message is a close-only action. Other callers retain the
  // original send behavior unless they explicitly ask to save a draft.
  if (action === "done" && body.message === undefined && body.customMessage === undefined) return "close";
  return "send";
}

async function portalBridgeCall(id, body) {
  try {
    return await bridge.replyToDeskRequest(id, body);
  } catch (error) {
    if (error instanceof bridge.BridgeError) {
      throw Object.assign(new Error(error.message), {
        status: error.status || 502,
        code: error.code,
        websiteUnitPath: error.websiteUnitPath
      });
    }
    throw error;
  }
}

/**
 * Portal staff next steps. Saving a draft only writes the CMS request payload;
 * it never calls the website bridge and never changes ticket status. Sending
 * is a separate operation and requires a valid university student address.
 * Done can close the ticket without email, or send a reviewed resolution first.
 */
async function portalNextStep(request, response, session, id) {
  if (!isPortalStaff(session)) {
    throw Object.assign(new Error("Only Portal staff can use Portal next-step actions."), { status: 403 });
  }
  const body = await readJson(request);
  const row = await db.getRequest(id);
  if (!row || !isPortalTicket(row) || !visibleToDesk(session, row)) {
    throw Object.assign(new Error("That Portal request was not found."), { status: 404 });
  }

  const action = String(body.action || "").toLowerCase();
  const templates = portalNextStepTemplates(row);
  if (!Object.hasOwn(templates, action)) {
    throw Object.assign(new Error("Choose Visit required, Payment required, or Done."), { status: 400 });
  }
  const template = templates[action];
  const mode = portalNextStepMode(body, action);
  const rawMessage = body.message !== undefined ? body.message : body.customMessage;
  if (rawMessage !== undefined && String(rawMessage).length > 4000) {
    throw Object.assign(new Error("The message must be 4000 characters or fewer."), { status: 400 });
  }
  const message = str(rawMessage || "", 4000).trim();
  const typedTo = str(body.to || "", 200).trim();
  const now = new Date().toISOString();

  if (mode === "draft") {
    if (!message) throw Object.assign(new Error("Edit the message before saving the draft."), { status: 400 });
    // A draft may be saved before an address is known. If an address is
    // supplied, it still must be a student-facing UNN address.
    let to = typedTo;
    if (to && !validPortalEmail(to)) portalRecipient(row, to);
    const drafts = row.payload && row.payload.drafts && typeof row.payload.drafts === "object" && !Array.isArray(row.payload.drafts)
      ? { ...row.payload.drafts }
      : {};
    const draft = {
      ...(drafts[action] || {}),
      action,
      message,
      to: to.toLowerCase(),
      updatedAt: now,
      updatedBy: session.email,
      status: "draft"
    };
    drafts[action] = draft;
    const payload = { ...(row.payload || {}), drafts };
    await db.patchRequest(id, { payload });
    await db.addRequestEvent({
      requestId: id,
      kind: "portal-draft",
      detail: `${template.label} draft saved; not emailed`,
      author: session.email
    });
    const fresh = await db.getRequest(id);
    return json(response, 200, {
      request: summariseRequest(fresh || { ...row, payload }),
      nextStep: { ...template, message, to: draft.to },
      draft,
      saved: true,
      sent: false,
      emailed: false,
      channel: null
    });
  }

  if (mode === "close") {
    if (!bridge.bridgeConfigured()) {
      throw Object.assign(new Error(bridge.bridgeProblem()), { status: 503, code: "BRIDGE_CLOSED" });
    }
    const result = await portalBridgeCall(id, {
      author: session.email,
      close: true,
      status: "closed",
      outcome: "done"
    });
    const reply = result.request || {};
    const payload = {
      ...(row.payload || {}),
      ...(Array.isArray(reply.messages) ? { messages: reply.messages } : {}),
      nextStep: "done",
      nextStepAt: now,
      nextStepBy: session.email,
      outcome: "done",
      resolvedAt: now
    };
    await db.patchRequest(id, { payload, status: "closed" });
    await db.addRequestEvent({
      requestId: id,
      kind: "portal-next-step",
      detail: "Done — ticket closed; no email sent",
      author: session.email
    });
    const fresh = await db.getRequest(id);
    return json(response, 200, {
      request: summariseRequest(fresh || { ...row, payload, status: "closed" }),
      nextStep: { action, label: template.label, message: "" },
      done: true,
      closed: true,
      saved: false,
      sent: false,
      emailed: false,
      channel: null
    });
  }

  if (!message) throw Object.assign(new Error("Edit the message before sending it."), { status: 400 });
  const to = portalRecipient(row, typedTo);
  if (!bridge.bridgeConfigured()) {
    throw Object.assign(new Error(bridge.bridgeProblem()), { status: 503, code: "BRIDGE_CLOSED" });
  }
  const status = action === "done" ? "closed" : "in-progress";
  const outcome = action === "visit" ? "visit" : action === "done" ? "done" : (row.payload && row.payload.outcome) || null;
  const result = await portalBridgeCall(id, {
    message,
    author: session.email,
    to,
    status,
    ...(outcome ? { outcome } : {}),
    nextStep: action
  });

  const reply = result.request || {};
  const replyMessages = Array.isArray(reply.messages) ? reply.messages : null;
  const lastReply = replyMessages && replyMessages.length ? replyMessages[replyMessages.length - 1] : null;
  const deliveryStatus = result.emailed ? "emailed" : result.channel === "file" ? "saved-locally" : "not-sent";
  const deliveryError = result.deliveryError || (result.channel === "file" ? "Saved locally; no email was sent." : "");
  const entry = {
    from: session.email,
    at: now,
    text: message,
    nextStep: action,
    deliveryStatus,
    deliveryError
  };
  const messages = lastReply && lastReply.text === message
    ? [...replyMessages.slice(0, -1), { ...lastReply, ...entry }]
    : [...((row.payload && row.payload.messages) || []), entry];
  const drafts = row.payload && row.payload.drafts && typeof row.payload.drafts === "object" && !Array.isArray(row.payload.drafts)
    ? { ...row.payload.drafts }
    : {};
  drafts[action] = {
    ...(drafts[action] || {}),
    action,
    message,
    to,
    updatedAt: now,
    updatedBy: session.email,
    sentAt: now,
    status: deliveryStatus
  };
  const payload = {
    ...(row.payload || {}),
    messages,
    drafts,
    nextStep: action,
    nextStepAt: now,
    nextStepBy: session.email,
    outcome
  };
  if (action === "visit") payload.summonedAt = now;
  if (action === "done") payload.resolvedAt = now;

  await db.patchRequest(id, { payload, status });
  await db.addRequestEvent({
    requestId: id,
    kind: "portal-next-step",
    detail: `${template.label} — ${result.emailed ? "emailed" : "delivery attempted; no email sent"}`,
    author: session.email
  });

  const fresh = await db.getRequest(id);
  return json(response, 200, {
    request: summariseRequest(fresh || { ...row, payload, status }),
    nextStep: { action, label: template.label, message, to },
    sent: true,
    done: action === "done",
    closed: action === "done",
    emailed: Boolean(result.emailed),
    channel: result.channel || null,
    deliveryError
  });
}

async function patchRequest(request, response, session, id) {
  const body = await readJson(request);
  const row = await db.getRequest(id);
  if (!visibleToDesk(session, row)) {
    throw Object.assign(new Error("That request was not found."), { status: 404 });
  }
  assertPortalMutationAllowed(session, row);

  const patch = {};
  if (body.status !== undefined) {
    const status = String(body.status);
    if (!REQUEST_STATUSES.has(status)) {
      throw Object.assign(new Error("Status must be new, in-progress or closed."), { status: 400 });
    }
    // A booking's status is a decision, not a label. "approved", "accepted",
    // "sent" and "declined" are produced by the decision route after Zoom and
    // the client's inbox have been dealt with; letting the status menu write
    // over one of them silently moved a confirmed booking back to "new" — the
    // block stayed held and the client kept their link, while the queue said
    // nothing had been decided. Only a reviewer of a non-booking may relabel.
    if (isBooking(row)) {
      throw Object.assign(
        new Error(
          "A meeting booking is confirmed or declined from its booking card, not from the status menu. That keeps Zoom and the client's email in step with the record."
        ),
        { status: 409 }
      );
    }
    patch.status = status;
  }
  if (body.note !== undefined) patch.note = str(body.note, 4000);
  if (!Object.keys(patch).length) throw Object.assign(new Error("Nothing to update."), { status: 400 });

  const rows = await db.patchRequest(id, patch);
  const changed = [];
  if (patch.status && patch.status !== row.status) changed.push(`status → ${patch.status}`);
  if (patch.note !== undefined) changed.push("note updated");
  await db.addRequestEvent({
    requestId: id,
    kind: patch.status ? patch.status : "note",
    detail: changed.join(" · "),
    author: session.email
  });

  json(response, 200, { request: summariseRequest(rows[0]) });
}

/**
 * Accept or decline a meeting booking.
 *
 * The CMS does not own Zoom or the mail transport, so it does not perform the
 * decision — it asks the website to, then records what actually happened. That
 * ordering matters: the request row is only moved to "accepted" once the
 * website has answered, so the queue never claims something that did not occur.
 *
 * If Zoom refuses, the booking is still accepted (the officer decided it, and
 * the client is coming) and the reason is stored so the officer can fix it and
 * retry. The client is only ever emailed with a link Zoom really created.
 */
async function decideBooking(request, response, session, id) {
  const body = await readJson(request);
  const action = String(body.action || "").toLowerCase();
  const ACTIONS = new Set(["approve", "accept", "send", "decline"]);
  if (!ACTIONS.has(action)) {
    throw Object.assign(new Error('Action must be "approve", "accept", "send" or "decline".'), { status: 400 });
  }

  const row = await db.getRequest(id);
  if (!visibleToDesk(session, row)) {
    throw Object.assign(new Error("That request was not found."), { status: 404 });
  }
  assertPortalMutationAllowed(session, row);
  if (!isBooking(row)) {
    throw Object.assign(
      new Error("Only a meeting booking goes through approval. Use the status menu for anything else."),
      { status: 400 }
    );
  }

  // --- who may do which step
  //
  // Administrators and the Innovation director reviewer approve. The unit
  // officer accepts and sends. A unit officer can never approve their own
  // request, which is the whole point of the gate.
  if (action === "approve" && !isDirector(session)) {
    throw Object.assign(
      new Error("Only an administrator or the Innovation director reviewer can approve a request. It will reach your unit once it has been approved."),
      { status: 403 }
    );
  }

  // --- the state machine
  const EXPECTED = {
    approve: ["new"],
    accept: ["approved", "accepted"],
    send: ["accepted"],
    decline: ["new", "approved", "accepted", "sent"]
  };
  if (!EXPECTED[action].includes(row.status)) {
    throw Object.assign(new Error(explainWrongState(action, row.status)), { status: 409 });
  }
  if (action === "accept" && row.status === "accepted" && bookingZoomReady(row.payload || {})) {
    throw Object.assign(new Error("That booking has already been accepted and its Zoom links are ready."), { status: 409 });
  }

  if (!bridge.bridgeConfigured()) {
    throw Object.assign(new Error(bridge.bridgeProblem()), { status: 503, code: "BRIDGE_CLOSED" });
  }

  const note = str(body.note || "", 2000);
  const notify = body.notify !== false;

  let result;
  try {
    result = await bridge.decideBooking(id, { action, note, notify, author: session.email });
  } catch (error) {
    if (error instanceof bridge.BridgeError) {
      throw Object.assign(new Error(error.message), { status: error.status || 502, code: error.code });
    }
    throw error;
  }

  const meeting = result.meeting || {};

  // --- mirror what the website actually did
  const STATUS_FOR = { approve: "approved", accept: "accepted", send: "sent", decline: "declined" };
  const status = STATUS_FOR[action];
  const released = action === "decline" && (row.status === "accepted" || row.status === "sent");
  const knownZoom = Boolean(meeting.zoomMeetingId || meeting.zoomUncancelled || (row.payload && row.payload.zoomMeetingId) ||
    (Array.isArray(meeting.days) && meeting.days.some((day) => day.zoomMeetingId)) ||
    (row.payload && Array.isArray(row.payload.days) && row.payload.days.some((day) => day.zoomMeetingId)));

  const payload = {
    ...(row.payload || {}),
    // The website creates a separate Zoom room for every day. Its decision
    // response contains the updated days; the row we read before calling it
    // still contains the empty, pre-acceptance days. Copy the returned days
    // as well as the headline link, or this patch overwrites the website's
    // mirror and the CMS says "Not created yet" for rooms that exist.
    days: Array.isArray(meeting.days) && meeting.days.length
      ? meeting.days
      : (row.payload && row.payload.days) || [],
    dayCount: meeting.dayCount || (row.payload && row.payload.dayCount) || 0,
    decision: status,
    decidedBy: session.email,
    decidedAt: meeting.decidedAt || new Date().toISOString(),
    zoomStatus: released
      ? ["cancelled", "cancellation-failed"].includes(meeting.zoomStatus)
        ? meeting.zoomStatus
        : knownZoom ? "cancellation-failed" : "none"
      : meeting.zoomStatus || (row.payload && row.payload.zoomStatus) || "none",
    clientNotified: action === "decline" || action === "send" ? Boolean(result.emailed) : (row.payload && row.payload.clientNotified),
    zoomJoinUrl: released && meeting.zoomStatus !== "cancellation-failed" ? null : meeting.zoomLink || null,
    zoomStartUrl: released && meeting.zoomStatus !== "cancellation-failed" ? null : meeting.zoomStartUrl || (row.payload && row.payload.zoomStartUrl) || null,
    zoomHostEmail: released ? null : meeting.zoomHostEmail || (row.payload && row.payload.zoomHostEmail) || null,
    zoomExpectedHost: meeting.zoomExpectedHost || (row.payload && row.payload.zoomExpectedHost) || null,
    zoomMeetingId: released && meeting.zoomStatus !== "cancellation-failed" ? null : meeting.zoomMeetingId || null,
    zoomPassword: released && meeting.zoomStatus !== "cancellation-failed" ? null : meeting.zoomPassword || null,
    zoomUncancelled: meeting.zoomUncancelled || (row.payload && row.payload.zoomUncancelled) || null,
    zoomError: meeting.zoomError || "",
    approvedBy: meeting.approvedBy || (action === "approve" ? session.email : row.payload && row.payload.approvedBy) || "",
    approvedAt: meeting.approvedAt || (action === "approve" ? new Date().toISOString() : row.payload && row.payload.approvedAt) || "",
    acceptedBy: meeting.acceptedBy || (action === "accept" ? session.email : row.payload && row.payload.acceptedBy) || "",
    acceptedAt: meeting.acceptedAt || (action === "accept" ? new Date().toISOString() : row.payload && row.payload.acceptedAt) || "",
    sentBy: meeting.sentBy || (action === "send" ? session.email : row.payload && row.payload.sentBy) || "",
    sentAt: meeting.sentAt || (action === "send" ? new Date().toISOString() : row.payload && row.payload.sentAt) || ""
  };

  await db.patchRequest(id, { status, payload, note: note || row.note });
  await db.addRequestEvent({
    requestId: id,
    kind: status,
    detail: describeStep(action, meeting, result, released, notify),
    author: session.email
  });

  json(response, 200, {
    request: summariseRequest((await db.getRequest(id)) || { ...row, status, payload }),
    zoom: result.zoom || null,
    emailed: Boolean(result.emailed),
    emailError: result.emailError || "",
    awaitingSend: Boolean(result.awaitingSend)
  });
}

/** A sentence that explains why this step is not available yet. */
function explainWrongState(action, status) {
  const labels = {
    new: "new — waiting for approval",
    approved: "approved — waiting for the Innovation Unit",
    accepted: "accepted — the Zoom link is ready to send",
    sent: "sent — the client already has the link",
    declined: "declined",
    "in-progress": "in progress",
    closed: "closed"
  };
  const now = labels[status] || status;

  if (status === "declined") return "That booking was declined. Start again from the website.";
  if (action === "approve") {
    if (status === "approved") return "The request has already been approved.";
    return `That request is ${now}, so there is nothing to approve.`;
  }
  if (action === "accept") {
    if (status === "new") {
      return "This request has not been approved yet, so it cannot be accepted. It will appear in the Innovation Unit once it is approved.";
    }
    if (status === "sent") return "That booking has already been accepted.";
    return `That request is ${now}, so it cannot be accepted.`;
  }
  if (action === "send") {
    if (status === "new" || status === "approved") {
      return "There is no Zoom link yet. Accept the booking first, so Zoom creates the meeting.";
    }
    if (status === "sent") return "The link has already been sent for this booking.";
    return `That request is ${now}, so there is nothing to send.`;
  }
  return `That request is ${now}.`;
}

/** One line for the history, saying what really happened. */
function describeStep(action, meeting, result, released, notify) {
  const mail = result.emailed ? " · client emailed" : notify === false ? " · client not emailed" : " · client email failed";
  if (action === "approve") return "approved by the director · sent to the Innovation Unit";
  if (action === "accept") {
    return `accepted · zoom ${meeting.zoomStatus || "none"}${meeting.zoomMeetingId ? ` ${meeting.zoomMeetingId}` : ""} · link held until sent`;
  }
  if (action === "send") return "zoom link emailed to the client";
  if (released) {
    // A release that could not delete the room is not the same event as one
    // that did, and the difference is somebody's wasted journey. Say which.
    //
    // Read it from the booking the website returned (zoomStatus is the field it
    // actually fills in) rather than a flag that only existed inside the
    // website — reading the wrong field made every successful cancellation
    // report itself as a failure.
    if (meeting && meeting.zoomStatus === "cancelled") return `released · zoom meeting cancelled${mail}`;
    if (meeting && ["none", "recorded"].includes(meeting.zoomStatus) && !meeting.zoomMeetingId && !meeting.zoomUncancelled) return `released · no Zoom meeting existed${mail}`;
    return `released · THE ZOOM ROOM IS STILL OPEN — cancel it by hand in Zoom${mail}`;
  }
  return `declined${mail}`;
}

async function addEvent(request, response, session, id) {
  const row = await db.getRequest(id);
  if (!visibleToDesk(session, row)) {
    throw Object.assign(new Error("That request was not found."), { status: 404 });
  }
  assertPortalMutationAllowed(session, row);
  const body = await readJson(request);
  const detail = requireString(body.detail, "Detail", 2000);
  await db.addRequestEvent({ requestId: id, kind: str(body.kind, 40) || "note", detail, author: session.email });
  const events = await db.listRequestEvents(id);
  json(response, 200, { events });
}

async function overview(response, session) {
  const ping = await db.dbPing();
  const all = await db.requestCounts();

  // A unit officer gets only their own row. Administrators and the director
  // reviewer get the whole board; Dean/HOD remain Portal-only reviewers.
  const ownDesk = isPortalReviewer(session) && !isDirectorReviewer(session) ? "portal" : canonicalDesk(session.desk);
  let counts = canViewAllUnits(session) ? all : ownDesk && all[ownDesk] ? { [ownDesk]: all[ownDesk] } : {};

  // ...and only the part of that row they can actually see. Without this the
  // glance said "1 new" while the queue it summarises showed nothing, because
  // unapproved requests are hidden from the unit. A count that disagrees with
  // the list underneath it is worse than no count.
  if (!canViewAllUnits(session)) {
    const hidden = await db.hiddenRequestCounts();
    for (const desk of Object.keys(counts)) {
      const byStatus = hidden[desk] || {};
      if (!Object.keys(byStatus).length) continue;
      const room = { ...counts[desk] };
      for (const [status, amount] of Object.entries(byStatus)) {
        room[status] = Math.max(0, (room[status] || 0) - amount);
        if (!room[status]) delete room[status];
      }
      counts[desk] = room;
    }
  }

  const totals = { new: 0, approved: 0, accepted: 0, sent: 0, declined: 0 };
  for (const desk of Object.values(counts)) {
    for (const [status, n] of Object.entries(desk)) {
      totals[status] = (totals[status] || 0) + n;
    }
  }

  json(response, 200, {
    counts,
    totals,
    editors: isAdmin(session) ? await db.countCmsUsers().catch(() => 0) : null,
    database: { label: db.dbLabel(), ...ping }
  });
}

/* --- Staff accounts ------------------------------------------------------- */

/**
 * Creating and managing logins is an admin job. Passwords are hashed here and
 * never returned; the API answers with the account, not the secret.
 */
async function listAccounts(response, session) {
  requireAdmin(session);
  const users = await db.listCmsUsers();
  json(response, 200, {
    accounts: users.map((user) => ({
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      desk: user.desk || null,
      active: user.active !== false,
      // A person who registered but has not been approved yet is not a
      // working account; the Staff screen says so instead of listing them
      // beside real ones with no explanation.
      status: user.status || "active",
      askedFor: user.requested_role === "admin" ? "director" : user.requested_desk || null,
      lastSeenAt: user.last_seen_at,
      createdAt: user.created_at
    }))
  });
}

// Same shape the website uses. The loose version accepted "<" and ">".
const EMAIL_PATTERN = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;

async function createAccount(request, response, session) {
  requireAdmin(session);
  const body = await readJson(request);

  const email = requireString(body.email, "Email", 160).toLowerCase();
  if (!EMAIL_PATTERN.test(email)) {
    throw Object.assign(new Error("That does not look like an email address."), { status: 400 });
  }

  const name = str(body.name, 120) || email.split("@")[0];
  const role = body.role !== undefined
    ? String(body.role).toLowerCase()
    : body.admin === true ? "admin" : "editor";
  if (!ALLOWED_ROLES.has(role)) {
    throw Object.assign(new Error("That account role is not recognised."), { status: 400 });
  }

  // Dean/HOD reviewers are Portal-scoped. The director reviewer has an
  // all-unit visibility scope and does not need a single desk attached.
  let desk = null;
  if (PORTAL_REVIEWER_ROLES.has(role)) {
    desk = role === "director" ? null : "portal";
  } else if (role !== "admin") {
    desk = requireString(body.desk, "Unit", 40).toLowerCase();
    const units = await db.listUnits();
    if (!units.some((unit) => unit.id === desk)) {
      throw Object.assign(new Error("That unit does not exist."), { status: 400 });
    }
  }

  const password = requireString(body.password, "Password", 200);
  if (password.length < 10) {
    throw Object.assign(new Error("Use a password of at least 10 characters."), { status: 400 });
  }

  if (await db.findCmsUserByEmail(email)) {
    throw Object.assign(new Error("An account with that email already exists."), { status: 409 });
  }

  const rows = await db.createCmsUser({
    email,
    name,
    role,
    desk,
    password_hash: auth.hashPassword(password)
  });
  const user = rows[0];
  json(response, 201, {
    account: { id: user.id, email: user.email, name: user.name, role: user.role, desk: user.desk || null }
  });
}

async function updateAccount(request, response, session, id) {
  requireAdmin(session);
  const body = await readJson(request);
  const user = await db.findCmsUserById(id);
  if (!user) throw Object.assign(new Error("That account was not found."), { status: 404 });

  const patch = {};

  if (body.name !== undefined) patch.name = str(body.name, 120);

  const roleChanged = body.role !== undefined || body.admin !== undefined;
  const role = body.role !== undefined
    ? String(body.role).toLowerCase()
    : body.admin !== undefined
      ? body.admin === true ? "admin" : "editor"
      : user.role || "editor";
  if (roleChanged && !ALLOWED_ROLES.has(role)) {
    throw Object.assign(new Error("That account role is not recognised."), { status: 400 });
  }

  let desk = user.desk || null;
  if (body.desk !== undefined) {
    desk = body.desk === null || body.desk === "" ? null : String(body.desk).toLowerCase();
  }
  if (PORTAL_REVIEWER_ROLES.has(role)) {
    desk = role === "director" ? null : "portal";
  } else if (role === "admin" && (roleChanged || body.desk !== undefined)) {
    desk = null;
  } else if (role === "editor") {
    if (!desk && (roleChanged || body.desk !== undefined)) {
      throw Object.assign(new Error("Choose which unit this person answers for."), { status: 400 });
    }
    if (desk) {
      const units = await db.listUnits();
      if (!units.some((unit) => unit.id === desk)) {
        throw Object.assign(new Error("That unit does not exist."), { status: 400 });
      }
    }
  }
  if (roleChanged) patch.role = role;
  if (roleChanged || body.desk !== undefined) patch.desk = desk;

  if (body.active !== undefined) patch.active = Boolean(body.active);

  // A new password, for the "they forgot it" case. Never readable afterwards.
  if (body.password !== undefined) {
    const password = requireString(body.password, "Password", 200);
    if (password.length < 10) {
      throw Object.assign(new Error("Use a password of at least 10 characters."), { status: 400 });
    }
    patch.password_hash = auth.hashPassword(password);
  }

  if (!Object.keys(patch).length) throw Object.assign(new Error("Nothing to update."), { status: 400 });

  // An account that signs itself out of admin, or out of its own unit, is a
  // mistake worth refusing rather than explaining afterwards.
  if (user.email === session.email && patch.role && patch.role !== "admin" && user.role === "admin") {
    const admins = (await db.listCmsUsers()).filter((row) => row.role === "admin" && row.active !== false);
    if (admins.length <= 1) {
      throw Object.assign(new Error("This is the only admin account. Make another admin first."), { status: 400 });
    }
  }

  const rows = await db.updateCmsUser(id, patch);
  const updated = rows[0];
  json(response, 200, {
    account: {
      id: updated.id,
      email: updated.email,
      name: updated.name,
      role: updated.role,
      desk: updated.desk || null,
      active: updated.active !== false
    }
  });
}

async function deleteAccount(response, session, id) {
  requireAdmin(session);
  const user = await db.findCmsUserById(id);
  if (!user) throw Object.assign(new Error("That account was not found."), { status: 404 });
  if (user.email === session.email) {
    throw Object.assign(new Error("You cannot delete the account you are signed in with."), { status: 400 });
  }
  await db.deleteCmsUser(id);
  json(response, 200, { deleted: user.email });
}

/* --- Registration ---------------------------------------------------------
 *
 * A unit officer does not ask for an account — they register, and the
 * director says yes. Two things follow from that:
 *
 *   - registering is the only unauthenticated write, so it is rate-limited and
 *     it can only ever create a `pending` row. It cannot choose to be an admin
 *     and cannot grant itself a unit; it can only ask.
 *   - the unit is fixed at the moment of approval, by the director. If the
 *     person asked for the wrong office, the director changes it there rather
 *     than the person re-registering.
 */

/**
 * The address a request came from, for rate-limiting registrations.
 *
 * Only used to slow down guessing and spam; it never identifies a person. The
 * forwarded header is honoured because the CMS runs behind the preview proxy,
 * where every request would otherwise look like the same local address.
 */
function clientIp(request) {
  const forwarded = request.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }
  return String(request.socket && request.socket.remoteAddress ? request.socket.remoteAddress : "unknown");
}

const REGISTER_LOCK = new Map();       // ip -> { count, resetAt }
const REGISTER_MAX = 5;
const REGISTER_WINDOW_MS = 60 * 60 * 1000;

function registrationAllowed(ip) {
  const entry = REGISTER_LOCK.get(ip);
  if (!entry || entry.resetAt <= Date.now()) return true;
  return entry.count < REGISTER_MAX;
}

function noteRegistration(ip) {
  const entry = REGISTER_LOCK.get(ip);
  if (!entry || entry.resetAt <= Date.now()) {
    REGISTER_LOCK.set(ip, { count: 1, resetAt: Date.now() + REGISTER_WINDOW_MS });
    return;
  }
  entry.count += 1;
}

/** The units and read-only offices a person may ask for. */
async function registrationChoices() {
  const units = await db.listUnits();
  return [
    { id: "director", label: "Administrator — full access", role: "admin", desk: null },
    { id: "dean", label: "Dean — read-only Portal review", role: "dean", desk: "portal" },
    { id: "hod", label: "HOD — read-only Portal review", role: "hod", desk: "portal" },
    { id: "director-review", label: "Director — all units; read-only except Innovation", role: "director", desk: null },
    ...units
      .filter((unit) => unit && unit.id)
      .map((unit) => ({ id: unit.id, label: unit.name || unit.label || unit.id, role: "editor", desk: unit.id }))
  ];
}

function registrationChoiceFor(row, choices) {
  if (row.requested_role === "admin") return choices.find((choice) => choice.role === "admin") || null;
  const reviewer = choices.find((choice) => choice.role === row.requested_role && PORTAL_REVIEWER_ROLES.has(choice.role));
  if (reviewer) return reviewer;
  return choices.find((choice) => choice.id === row.requested_desk) || null;
}

/**
 * Does this address already have an account, and can it be signed in?
 *
 *   GET /api/register/status?email=...
 *
 * The register form needs this because "an account with that email already
 * exists" leaves the person stuck: they cannot remember whether they finished
 * registering, whether an administrator approved them, or whether they should be
 * resetting a password instead. It reveals no password and no name — only what
 * they must do next, and only to somebody who typed the address.
 *
 * `canSignIn: false` is the important case. A pending or rejected request is
 * not an account anybody can use, and asking the director to reset its
 * password does nothing; the person has to wait, or register again.
 */
async function handleRegisterStatus(request, response) {
  const url = new URL(request.url, "http://localhost");
  const email = String(url.searchParams.get("email") || "").trim().toLowerCase();

  if (!email || !EMAIL_PATTERN.test(email)) {
    throw Object.assign(new Error("Enter the email address you registered with."), { status: 400 });
  }

  const user = await db.findCmsUserByEmail(email);
  if (!user) {
    json(response, 200, { known: false });
    return;
  }

  const status = String(user.status || (user.active === false ? "rejected" : "active"));
  json(response, 200, {
    known: true,
    status,
    // Only an approved account can be signed into, so only that one can have
    // its password reset. Saying so here is what stops a person waiting for a
    // reset email that was never going to come.
    canSignIn: status === "active",
    message:
      status === "pending"
        ? "This address has already asked to join. The request is still waiting for an administrator to approve it — there is nothing to register again, and a password reset cannot help until it is approved."
        : status === "rejected"
          ? "This address already asked to join and the request was not approved. Ask an administrator to approve it, or register with a different address."
          : "This address already has an account, so you do not need to register again. Sign in, or use \"Forgot password\" to set a new one."
  });
}

async function handleRegister(request, response) {
  const ip = clientIp(request);
  if (!registrationAllowed(ip)) {
    throw Object.assign(
      new Error("Too many registrations from this connection. Try again in an hour."),
      { status: 429 }
    );
  }

  const body = await readJson(request);
  const email = requireString(body.email, "Email", 160).toLowerCase();
  if (!EMAIL_PATTERN.test(email)) {
    throw Object.assign(new Error("That does not look like an email address."), { status: 400 });
  }

  const name = requireString(body.name, "Your name", 120);
  const asked = requireString(body.office, "Office", 40).toLowerCase();

  const choices = await registrationChoices();
  const choice = choices.find((entry) => entry.id === asked);
  if (!choice) {
    throw Object.assign(new Error("Choose the office you work in."), { status: 400 });
  }

  const password = requireString(body.password, "Password", 200);
  if (password.length < 10) {
    throw Object.assign(new Error("Use a password of at least 10 characters."), { status: 400 });
  }

  if (await db.emailIsTaken(email)) {
    // Deliberately the same answer for a pending, active or rejected account:
    // this endpoint must not tell a stranger which addresses exist.
    throw Object.assign(
      new Error("An account with that email already exists. Sign in, or ask the director to reset it."),
      { status: 409 }
    );
  }

  noteRegistration(ip);

  // Everything here is a *request*. `role` and `desk` stay null so a pending
  // row cannot be treated as a working account by any later query.
  const rows = await db.createCmsUser({
    email,
    name,
    role: "editor",
    desk: null,
    password_hash: auth.hashPassword(password),
    status: "pending",
    requested_desk: choice.desk || (choice.role === "admin" ? null : choice.id),
    requested_role: choice.role
  });
  const user = rows[0];

  console.log(`[register] ${email} asked to join as ${choice.id} (waiting for an administrator)`);

  // Tell an administrator, or a request sits in the Approvals tab unseen. This is a
  // notification only: it must never fail the registration, so its failure is
  // logged and nothing more. The link goes to the CMS itself, which is why it
  // is built from the address this request arrived on.
  const origin = requestOrigin(request);
  if (mail.mailConfigured()) {
    mail
      .send({
        to: SUPER_ADMIN_ALERT_TO,
        subject: `New CMS access request: ${name}`,
        heading: "Someone asked to join the CMS",
        text:
          `${name} (${email}) asked for access as ${choice.label || choice.id}.\n\n` +
          `They cannot sign in until an administrator approves the request.\n\n` +
          (origin ? `Open the Approvals tab: ${origin}/\n` : `Open the Approvals tab of the CMS.\n`)
      })
      .then((sent) => {
        if (!sent.ok) console.error(`[register] administrator could not be emailed about ${email}: ${sent.error}`);
      })
      .catch((error) => console.error(`[register] administrator email failed: ${error.message}`));
  }

  json(response, 201, {
    registered: true,
    pending: true,
    account: { email: user.email, name: user.name },
    message:
      "Registration received. An administrator has to approve it before you can sign in — it usually takes a working day."
  });
}

async function listPending(request, response, session) {
  requireAdmin(session);
  const [rows, choices] = await Promise.all([db.listPendingUsers(), registrationChoices()]);
  json(response, 200, {
    pending: rows.map((row) => {
      const choice = registrationChoiceFor(row, choices);
      return {
        id: row.id,
        email: row.email,
        name: row.name,
        createdAt: row.created_at,
        askedFor: choice ? choice.id : row.requested_desk || "",
        askedForLabel: choice ? choice.label : row.requested_desk || "—"
      };
    }),
    choices
  });
}

/**
 * Say yes.
 *
 * An administrator may hand over a different unit than the one asked for: the
 * office someone works in is the administrator's to know, not the registrant's
 * to declare. `desk` here wins over what was requested.
 */
async function approveRegistration(request, response, session, id) {
  requireAdmin(session);
  const body = await readJson(request);

  const row = await db.findCmsUserById(id);
  if (!row) throw Object.assign(new Error("That registration was not found."), { status: 404 });
  if (row.status !== "pending") {
    throw Object.assign(new Error("That registration has already been reviewed."), { status: 409 });
  }

  const role = body.role !== undefined
    ? String(body.role).toLowerCase()
    : row.requested_role || "editor";
  if (!ALLOWED_ROLES.has(role)) {
    throw Object.assign(new Error("That role is not recognised."), { status: 400 });
  }

  let desk = null;
  if (PORTAL_REVIEWER_ROLES.has(role)) {
    desk = role === "director" ? null : "portal";
  } else if (role !== "admin") {
    const wanted = String(body.desk || row.requested_desk || "").toLowerCase();
    const units = await db.listUnits();
    if (!units.some((unit) => unit.id === wanted)) {
      throw Object.assign(
        new Error("Choose which unit this person answers for before approving."),
        { status: 400 }
      );
    }
    desk = wanted;
  }

  const rows = await db.approveCmsUser(id, { desk, role, reviewer: session.email });
  // Password hashes must never leave the server, even to the director.
  const approved = rows[0] || {};
  delete approved.password_hash;

  json(response, 200, {
    approved: { id: approved.id, email: approved.email, name: approved.name, role: approved.role, desk: approved.desk || null }
  });
}

async function rejectRegistration(request, response, session, id) {
  requireAdmin(session);
  const row = await db.findCmsUserById(id);
  if (!row) throw Object.assign(new Error("That registration was not found."), { status: 404 });
  if (row.status !== "pending") {
    throw Object.assign(new Error("That registration has already been reviewed."), { status: 409 });
  }
  const rows = await db.rejectCmsUser(id, session.email);
  const rejected = rows[0] || {};
  delete rejected.password_hash;
  json(response, 200, { rejected: { id: rejected.id, email: rejected.email } });
}

/* --- Forgot password ------------------------------------------------------
 *
 * Two public steps and one private one.
 *
 *   POST /api/forgot          { email }            → always the same sentence
 *   GET  /api/reset/:token                         → is this link good?
 *   POST /api/reset/:token    { password }         → set it and sign out
 *
 * The first must never reveal whether an address has an account, so its answer
 * is identical either way. The other two answer honestly: by then the person
 * already holds a token that only reached them.
 */

/**
 * The address this request arrived on: scheme://host.
 *
 * A preview pane terminates TLS in front of the app, so `request.socket` says
 * http while the browser is on https. The forwarded headers are what the proxy
 * actually saw, and they are used when present. Any value is validated as a
 * plain http(s) origin before it is put into an email.
 */
function requestOrigin(request) {
  const first = (value) => String(value || "").split(",")[0].trim();
  const host = first(request.headers["x-forwarded-host"]) || first(request.headers.host);
  if (!host || !/^[A-Za-z0-9.\-:\[\]]+$/.test(host)) return "";
  const proto = first(request.headers["x-forwarded-proto"]) || (request.socket && request.socket.encrypted ? "https" : "http");
  const scheme = proto === "https" ? "https" : "http";
  return `${scheme}://${host}`;
}

function resetLinkForRequest(request, token) {
  const configured = String(process.env.CMS_PUBLIC_URL || "").trim();
  let origin = requestOrigin(request);

  if (configured) {
    try {
      const url = new URL(configured);
      if (url.protocol !== "http:" && url.protocol !== "https:") return "";
      origin = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
    } catch {
      return "";
    }
  }

  if (!origin) return "";
  const link = new URL("/", origin);
  link.searchParams.set("reset", token);
  return link.toString();
}

async function handleForgot(request, response) {
  const body = await readJson(request);
  const email = String(body.email || "").trim().toLowerCase();

  const sameAnswer = {
    sent: true,
    message:
      "If that email belongs to an active account here, a one-time reset link has been sent. Pending registrations must be approved by a Director before they can reset a password. The link expires in one hour."
  };

  if (!email || !EMAIL_PATTERN.test(email)) {
    throw Object.assign(new Error("Enter the email address you registered with."), { status: 400 });
  }

  if (!mail.mailConfigured()) {
    // Better to say this than to claim a link was sent into a void.
    throw Object.assign(
      new Error(
        "This CMS cannot send email yet, so a reset link cannot be delivered. Ask the director to set your password from the Staff tab."
      ),
      { status: 503, code: "MAIL_NOT_CONFIGURED" }
    );
  }

  // Rate limit per address, so this cannot be used to flood somebody.
  if (!auth.resetAllowed(email)) {
    // Still the same sentence: the limit is not a fact about their account.
    json(response, 200, sameAnswer);
    return;
  }

  const user = await auth.findAccountForReset(email);
  if (!user) {
    // No account, or one that cannot sign in. Same answer, same timing shape.
    json(response, 200, sameAnswer);
    return;
  }

  auth.noteReset(email);
  const { token } = await auth.startPasswordReset(user);

  const link = resetLinkForRequest(request, token);
  const minutes = 60;

  if (!link) {
    // Never email a link that cannot work. The director can set a password from
    // the Staff tab, which is the honest fallback.
    throw Object.assign(
      new Error(
        "This CMS does not know its own web address, so the reset link cannot be built. Ask the director to set your password from the Staff tab."
      ),
      { status: 503, code: "NO_PUBLIC_URL" }
    );
  }

  const sent = await mail.send({
    to: user.email,
    subject: "Reset your ICT Content Management password",
    heading: "Password reset",
    text:
      `Someone asked to reset the password for ${user.email} at the ICT Innovation Center content system.\n\n` +
      `Open this link to choose a new password:\n${link}\n\n` +
      `The link works once, and only for ${minutes} minutes.\n\n` +
      `If this was not you, ignore this message — your password has not changed.`,
    variables: {
      reset_link: link,
      expires_minutes: String(minutes),
      account_email: user.email
    }
  });

  if (!sent.ok) {
    console.error("[forgot] could not send the reset link:", sent.error);
    throw Object.assign(
      new Error(
        "The reset email could not be sent just now. Try again in a few minutes, or ask the director to set your password."
      ),
      { status: 502, code: "MAIL_FAILED" }
    );
  }

  console.log(`[forgot] reset link sent to ${user.email}`);
  json(response, 200, sameAnswer);
}

/** Is this link still good? The page asks before showing a password field. */
async function handleResetCheck(request, response, token) {
  const checked = await auth.checkResetToken(token);
  if (!checked.ok) {
    json(response, 200, { valid: false, reason: checked.reason });
    return;
  }
  json(response, 200, {
    valid: true,
    email: checked.user.email,
    name: checked.user.name || ""
  });
}

async function handleResetSubmit(request, response, token) {
  const body = await readJson(request);
  const password = String(body.password || "");
  if (password.length < 10) {
    throw Object.assign(new Error("Use a password of at least 10 characters."), { status: 400 });
  }
  if (body.confirm !== undefined && String(body.confirm) !== password) {
    throw Object.assign(new Error("The two passwords do not match."), { status: 400 });
  }

  const result = await auth.completePasswordReset(token, password);
  console.log(`[reset] password changed for ${result.email}; their sessions were ended`);
  json(response, 200, {
    reset: true,
    email: result.email,
    message: "Your password has been changed. You can sign in with the new one."
  });
}

/* --- Router --------------------------------------------------------------- */

/**
 * Handle every /api request. The pages themselves are served by server.js,
 * which also owns the HTTP details; this file only knows data.
 *
 * Returns true when the request was ours, false when the path is unknown.
 */
async function handleApi(request, response, url) {
  const pathname = url.pathname;
  if (!pathname.startsWith("/api/")) return false;

  const route = pathname.slice("/api/".length).replace(/\/$/, "");

  try {
    // --- session (the only unauthenticated routes)
    if (route === "session") {
      if (request.method === "POST") {
        if (!db.dbEnabled()) {
          json(response, 503, { error: "No database is configured, so the CMS cannot sign anyone in.", hint: db.configurationProblem(), code: db.configurationCode() });
          return true;
        }
        const body = await readJson(request);
        const { user, token } = await auth.signIn(body.email, body.password);
        // The token goes in the body as well as the cookie. A browser that
        // refuses to store the cookie (a preview pane does) can still keep the
        // token and send it as a header; one that stores it never has to.
        json(
          response,
          200,
          { user: describeUser(user), token },
          { "Set-Cookie": auth.sessionCookie(token, isSecure(request)) }
        );
        return true;
      }
      if (request.method === "DELETE") {
        // Whichever way this session arrived, end it: the header token and the
        // cookie can be the same string, but not always.
        const headerToken = bearerToken(request);
        const cookieToken = auth.getCookie(request, auth.SESSION_COOKIE);
        if (headerToken) auth.endSession(headerToken);
        if (cookieToken && cookieToken !== headerToken) auth.endSession(cookieToken);
        json(response, 200, { signedOut: true }, { "Set-Cookie": auth.clearCookie() });
        return true;
      }
      if (request.method === "GET") {
        const headerToken = bearerToken(request);
        const session = headerToken
          ? await auth.readSession(headerToken)
          : await auth.sessionFromRequest(request);
        const database = await databaseReachable();
        json(response, 200, {
          signedIn: Boolean(session),
          user: session ? describeUser(session) : null,
          // Where the public site lives. The CMS and the site are separate
          // applications, so the CMS has to be told the address to link to.
          site: process.env.SITE_URL || "http://localhost:3000",
          // Accepting a booking runs on the website (it owns Zoom and the
          // mail transport). The client needs to know whether that is wired
          // up before it offers the button.
          bridge: {
            ready: bridge.bridgeConfigured(),
            website: process.env.WEBSITE_URL || "",
            reason: bridge.bridgeProblem()
          },
          // Whether a "Send link" will actually reach the client. Read from the
          // website itself rather than assumed: EmailJS's free plan answers OK
          // for every address and delivers only to the account's own, so
          // "configured" and "can reach this client" are different questions.
          mail: await describeMail(),
          database: {
            label: db.dbLabel(),
            enabled: db.dbEnabled(),
            ok: database.ok,
            reason: database.reason,
            code: database.code
          }
        });
        return true;
      }
      json(response, 405, { error: "Method not allowed." });
      return true;
    }

    // --- register: the other unauthenticated route.
    //
    // It can only create a row waiting for an administrator, so the worst a
    // stranger can do is ask. Rate-limited inside the handler.
    if (route === "register/status") {
      if (request.method === "GET") {
        await handleRegisterStatus(request, response);
        return true;
      }
      json(response, 405, { error: "Method not allowed." });
      return true;
    }

    if (route === "register") {
      if (request.method === "POST") {
        await handleRegister(request, response);
        return true;
      }
      if (request.method === "GET") {
        // The offices a person may ask for, so the form can list them.
        json(response, 200, { offices: await registrationChoices() });
        return true;
      }
      json(response, 405, { error: "Method not allowed." });
      return true;
    }

    // --- forgot password: public, because the person cannot sign in.
    if (route === "forgot") {
      if (request.method === "POST") {
        await handleForgot(request, response);
        return true;
      }
      json(response, 405, { error: "Method not allowed." });
      return true;
    }

    const resetMatch = route.match(/^reset\/([A-Za-z0-9]+)$/);
    if (resetMatch) {
      const token = resetMatch[1];
      if (request.method === "GET") {
        await handleResetCheck(request, response, token);
        return true;
      }
      if (request.method === "POST") {
        await handleResetSubmit(request, response, token);
        return true;
      }
      json(response, 405, { error: "Method not allowed." });
      return true;
    }

    // --- everything below needs a session
    const session = await requireSession(request, response);
    if (!session) return true;

    if (route === "registrations") {
      if (request.method === "GET") {
        await listPending(request, response, session);
        return true;
      }
      json(response, 405, { error: "Method not allowed." });
      return true;
    }

    const registrationMatch = route.match(/^registrations\/([^/]+)\/(approve|reject)$/);
    if (registrationMatch) {
      const id = decodeURIComponent(registrationMatch[1]);
      if (request.method !== "POST") {
        json(response, 405, { error: "Method not allowed." });
        return true;
      }
      if (registrationMatch[2] === "approve") {
        await approveRegistration(request, response, session, id);
      } else {
        await rejectRegistration(request, response, session, id);
      }
      return true;
    }

    if (route === "accounts") {
      if (request.method === "GET") {
        await listAccounts(response, session);
        return true;
      }
      if (request.method === "POST") {
        await createAccount(request, response, session);
        return true;
      }
      json(response, 405, { error: "Method not allowed." });
      return true;
    }

    const accountMatch = route.match(/^accounts\/([^/]+)$/);
    if (accountMatch) {
      const id = decodeURIComponent(accountMatch[1]);
      if (request.method === "PATCH") {
        await updateAccount(request, response, session, id);
        return true;
      }
      if (request.method === "DELETE") {
        await deleteAccount(response, session, id);
        return true;
      }
      json(response, 405, { error: "Method not allowed." });
      return true;
    }

    if (route === "overview" && request.method === "GET") {
      await overview(response, session);
      return true;
    }

    if (route === "content") {
      if (request.method === "GET") {
        await listContent(response);
        return true;
      }
      if (request.method === "POST") {
        await saveContent(request, response, session, null);
        return true;
      }
      json(response, 405, { error: "Method not allowed." });
      return true;
    }

    const contentKey = route.match(/^content\/(.+)$/);
    if (contentKey) {
      const key = decodeURIComponent(contentKey[1]);
      if (request.method === "PUT") {
        await saveContent(request, response, session, key);
        return true;
      }
      if (request.method === "DELETE") {
        requireContentEditor(session);
        await deleteContentBlock(response, session, key);
        return true;
      }
      json(response, 405, { error: "Method not allowed." });
      return true;
    }

    if (route === "collections" && request.method === "GET") {
      await listCollections(response);
      return true;
    }

    const unitMatch = route.match(/^units\/?([^/]*)$/);
    if (unitMatch) {
      const id = unitMatch[1] ? validId(unitMatch[1], "Unit id") : null;
      if (request.method === "GET") {
        const units = await db.listUnits();
        if (!id) json(response, 200, { units });
        else {
          const unit = units.find((entry) => entry.id === id);
          if (!unit) throw Object.assign(new Error("That unit was not found."), { status: 404 });
          json(response, 200, { unit });
        }
      } else if (request.method === "POST" || request.method === "PUT") await saveUnit(request, response, session, id);
      else if (request.method === "DELETE" && id) {
        requireContentEditor(session);
        await db.deleteUnit(id);
        contentChanged(`unit:${id}`);
        json(response, 200, { deleted: id });
      } else json(response, 405, { error: "Method not allowed." });
      return true;
    }

    const serviceMatch = route.match(/^services\/?([^/]*)$/);
    if (serviceMatch) {
      const id = serviceMatch[1] ? validId(serviceMatch[1], "Service id") : null;
      if (request.method === "GET") {
        const rows = (await db.listServices()).map((row) => ({ ...row, fee: fromKobo(row.fee_kobo) }));
        if (!id) json(response, 200, { services: rows });
        else {
          const service = rows.find((entry) => entry.id === id);
          if (!service) throw Object.assign(new Error("That service was not found."), { status: 404 });
          json(response, 200, { service });
        }
      } else if (request.method === "POST" || request.method === "PUT") await saveService(request, response, session, id);
      else if (request.method === "DELETE" && id) {
        requireContentEditor(session);
        await db.deleteService(id);
        contentChanged(`service:${id}`);
        json(response, 200, { deleted: id });
      } else json(response, 405, { error: "Method not allowed." });
      return true;
    }

    const courseMatch = route.match(/^courses\/?([^/]*)$/);
    if (courseMatch) {
      const id = courseMatch[1] ? validId(courseMatch[1], "Course id") : null;
      if (request.method === "GET") {
        const rows = (await db.listCourses()).map((row) => ({ ...row, fee: fromKobo(row.fee_kobo) }));
        if (!id) json(response, 200, { courses: rows });
        else {
          const course = rows.find((entry) => entry.id === id);
          if (!course) throw Object.assign(new Error("That course was not found."), { status: 404 });
          json(response, 200, { course });
        }
      } else if (request.method === "POST" || request.method === "PUT") await saveCourse(request, response, session, id);
      else if (request.method === "DELETE" && id) {
        requireContentEditor(session);
        await db.deleteCourse(id);
        contentChanged(`course:${id}`);
        json(response, 200, { deleted: id });
      } else json(response, 405, { error: "Method not allowed." });
      return true;
    }

    if (route === "requests" && request.method === "GET") {
      await listRequests(response, session, url);
      return true;
    }

    const requestMatch = route.match(/^requests\/([^/]+)$/);
    if (requestMatch) {
      const id = decodeURIComponent(requestMatch[1]);
      if (request.method === "GET") {
        await getRequestDetail(response, session, id);
        return true;
      }
      if (request.method === "PATCH") {
        await patchRequest(request, response, session, id);
        return true;
      }
      json(response, 405, { error: "Method not allowed." });
      return true;
    }

    const decisionMatch = route.match(/^requests\/([^/]+)\/decision$/);
    if (decisionMatch && request.method === "POST") {
      await decideBooking(request, response, session, decodeURIComponent(decisionMatch[1]));
      return true;
    }

    const portalNextStepMatch = route.match(/^requests\/([^/]+)\/portal-next-step$/);
    if (portalNextStepMatch && request.method === "POST") {
      await portalNextStep(request, response, session, decodeURIComponent(portalNextStepMatch[1]));
      return true;
    }

    const replyMatch = route.match(/^requests\/([^/]+)\/reply$/);
    if (replyMatch && request.method === "POST") {
      await replyToRequest(request, response, session, decodeURIComponent(replyMatch[1]));
      return true;
    }

    const eventMatch = route.match(/^requests\/([^/]+)\/events$/);
    if (eventMatch && request.method === "POST") {
      await addEvent(request, response, session, decodeURIComponent(eventMatch[1]));
      return true;
    }

    json(response, 404, { error: "Not found." });
    return true;
  } catch (error) {
    // Every failure reaches the browser as a sentence, not a stack trace.
    const status = error.status || (error instanceof db.DbError ? error.status : 500);
    if (status >= 500) console.error("[cms]", error.message, error.detail || "");
    json(response, status, {
      error: error.message || "Something went wrong.",
      ...(error.code ? { code: error.code } : {}),
      ...(error.websiteUnitPath ? { websiteUnitPath: error.websiteUnitPath } : {})
    });
    return true;
  }
}

/**
 * A save is worth one line in the log: it is the trail that shows who changed
 * what, and it lets an operator confirm the write really happened.
 *
 * The public site runs in a different process and refreshes its small content
 * cache on its own, so nothing has to be told across the boundary.
 */
function contentChanged(key) {
  console.log(`[cms] content changed: ${key}`);
}

module.exports = {
  requestOrigin, resetLinkForRequest, handleApi };
