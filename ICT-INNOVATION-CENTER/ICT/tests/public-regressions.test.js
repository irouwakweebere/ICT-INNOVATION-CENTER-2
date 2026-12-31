"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ict-public-regressions-"));
const ownerFile = path.join(dataDir, "owner.json");
const owner = { registrationNumber: "2025/999999", fullName: "Regression Student", email: "regression@unn.edu.ng", department: "Computer Science", faculty: "Science", level: "300", gender: "Female", phone: "08012345678", photo: "test-roster/synthetic-face-test.jpg" };
fs.writeFileSync(ownerFile, JSON.stringify(owner));
const previous = Object.fromEntries([
  "DATA_DIR", "EMAIL_MODE", "SUPABASE_URL", "SUPABASE_SECRET_KEY",
  "ZOOM_ACCOUNT_ID", "ZOOM_CLIENT_ID", "ZOOM_CLIENT_SECRET", "ZOOM_ACCOUNT", "INTERNAL_BRIDGE_TOKEN", "PORTAL_OWNER_RECORD_FILE", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"
].map((key) => [key, process.env[key]]));
Object.assign(process.env, {
  DATA_DIR: dataDir, EMAIL_MODE: "file", SUPABASE_URL: "", SUPABASE_SECRET_KEY: "",
  ZOOM_ACCOUNT_ID: "test-account", ZOOM_CLIENT_ID: "test-client", ZOOM_CLIENT_SECRET: "test-secret",
  ZOOM_ACCOUNT: "zoom@example.test", INTERNAL_BRIDGE_TOKEN: "bridge-test", PORTAL_OWNER_RECORD_FILE: ownerFile,
  GOOGLE_CLIENT_ID: "google-regression", GOOGLE_CLIENT_SECRET: "google-regression-secret"
});
const nativeFetch = global.fetch;
const publicSite = require("../server");
const html = fs.readFileSync(path.join(__dirname, "../index.html"), "utf8");

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

function meeting(id, date, overrides = {}) {
  return { id, name: "Test visitor", email: "visitor@example.test", department: "Pharmacy", description: "A lecture", gender: "Female", phone: "08012345678", meetingType: "facility", venue: "conference", status: "approved", date, time: "09:00", endTime: "10:00", days: [{ date, startMinutes: 540, endMinutes: 600, time: "09:00", endTime: "10:00" }], ...overrides };
}

function zoomMock({ failures = new Set(), deletes = new Map() } = {}) {
  const calls = [];
  global.fetch = async (url, options = {}) => {
    const address = String(url);
    const method = options.method || "GET";
    if (address.includes("oauth/token")) return jsonResponse({ access_token: "zoom-test-token", expires_in: 3600 });
    if (method === "POST" && address.includes("/meetings")) {
      const body = JSON.parse(options.body);
      const date = body.start_time.slice(0, 10);
      calls.push({ method, date });
      if (failures.has(date)) return jsonResponse({ code: 3001, message: "temporary Zoom failure" }, 503);
      return jsonResponse({ id: `id-${date}`, join_url: `https://zoom.example.test/${date}`, start_url: `https://zoom.example.test/start/${date}`, host_email: "zoom@example.test", start_time: body.start_time, duration: body.duration }, 201);
    }
    if (method === "DELETE") {
      const id = address.split("/").pop();
      calls.push({ method, id });
      const status = deletes.get(id) || 204;
      return status === 204 ? new Response(null, { status }) : jsonResponse({ code: 3001, message: "cannot cancel" }, status);
    }
    throw new Error(`Unexpected fetch: ${method} ${address}`);
  };
  return calls;
}

test.after(() => {
  global.fetch = nativeFetch;
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("public rendering excludes unsupported CMS claims and preserves functional names", async () => {
  const values = new Map([
    ["hero.eyebrow", "UNIVERSITY OF NIGERIA, NSUKKA"],
    ["hero.title", "Technology & <future>\nNext line"], ["units.heading", "Units & support"],
    ["units.intro", "A <safe> introduction"], ["hero.note", "Notice <now>"],
    ["contact.email", "office@example.test"], ["contact.address", "ICT ZENITH BUILDING"],
    ["footer.tagline", "Line one\nLine two"], ["footer.credit", "A & B"]
  ]);
  const result = await publicSite.renderHomePage(html, { values, units: [{ id: "website", name: "Website & support", tagline: "Safe <text>", published: true }], courses: [] });
  assert.doesNotMatch(result, /Technology &amp; &lt;future&gt;|Units &amp; support|A &lt;safe&gt;|Notice|office@example\.test|ICT ZENITH|Line one|A &amp; B|Safe &lt;text&gt;/);
  assert.doesNotMatch(result, /data-content="(?:hero\.title|units\.heading|units\.intro|hero\.note|contact\.email|contact\.address|footer\.tagline|footer\.credit)"/);
  assert.match(result, /data-content="hero\.eyebrow">UNIVERSITY OF NIGERIA, NSUKKA/);
  assert.match(result, /<h1>ICT Innovation<br>Center\.<\/h1>/);
  assert.match(result, /<h3>Website &amp; support<\/h3>/);
});

test("About history is sourced and precedes the verified What We Do section", async () => {
  const result = await publicSite.renderHomePage(html, { values: new Map(), units: [], courses: [] });
  const historyAt = result.indexOf('id="ict-history"');
  const workAt = result.indexOf('id="about-work-heading"');
  assert.ok(historyAt >= 0 && workAt > historyAt, "history must appear before What We Do");
  assert.match(result, /Computing Centre/);
  assert.match(result, /https:\/\/ict\.unn\.edu\.ng\/mitt-section\//);
  assert.match(result, /https:\/\/www\.unn\.edu\.ng\/zenith-bank-donates-ultra-modern-ict-centre-to-unn\//);
  assert.match(result, /The ICT Unit deploys ICT infrastructure and services for administration, teaching, research and learning\./);
});

test("home training band is removed while the Training page remains available", async () => {
  const result = await publicSite.renderHomePage(html, { values: new Map(), units: [], courses: [] });
  assert.doesNotMatch(result, /training-band|course-preview|training-band-heading/);
  assert.match(result, /id="training-view"/);
  assert.match(result, /href="\?page=training" data-page="training"/);
});

test("published course data controls name-only options and unpublished units stay hidden", async () => {
  const result = await publicSite.renderHomePage(html, {
    values: new Map(), units: [{ id: "website", published: false }], courses: [
      { id: "coding", name: "Coding & robotics", fee_kobo: 4200000, published: true },
      { id: "data", name: "Data <Lab>", fee_kobo: 0, published: true },
      { id: "hidden", name: "Hidden course", fee_kobo: 10000, published: false }
    ]
  });
  assert.match(result, /<option value="coding">Coding &amp; robotics<\/option>/);
  assert.match(result, /<option value="data">Data &lt;Lab&gt;<\/option>/);
  assert.doesNotMatch(result, /data-course-fee|Payments:|₦|value="hidden"|value="basic"/);
  assert.match(result, /data-unit="website" data-unit-unpublished hidden/);
});

test("Website Unit contact and legacy account addresses are validated honestly", () => {
  const application = {
    fullName: "Website Student", gender: "Female", phone: "08012345678",
    registrationNumber: "2026/123456", department: "Computer Science",
    faculty: "Science", level: "100", purpose: "Student email address"
  };
  assert.equal(publicSite.validateUnitRequest("website", application), null);
  assert.match(publicSite.validateUnitRequest("website", { ...application, personalEmail: "not-an-email" }), /contact email/);
  assert.equal(publicSite.validateUnitRequest("website", { ...application, personalEmail: "student@example.com" }), null);
  assert.match(publicSite.validateUnitRequest("website", { ...application, otherEmail: "student@gmail.com" }), /@unn\.edu\.ng/);
  assert.equal(publicSite.validateUnitRequest("website", { ...application, otherEmail: "student@unn.edu.ng" }), null);
});

test("public payment exports are removed with the provider integration", () => {
  assert.equal(publicSite.persistPayment, undefined);
  assert.equal(publicSite.confirmPaystackPayment, undefined);
  assert.equal(publicSite.payments, undefined);
});

test("Zoom retry keeps existing days and creates only the missing ones", async () => {
  const failures = new Set(["2035-03-02"]);
  const calls = zoomMock({ failures });
  const first = { date: "2035-03-01", startMinutes: 540, endMinutes: 600, time: "09:00", endTime: "10:00", zoom: { meetingId: "existing", joinUrl: "https://zoom.example.test/existing" } };
  const second = { date: "2035-03-02", startMinutes: 540, endMinutes: 600, time: "09:00", endTime: "10:00" };
  const booking = meeting("ICT-M-TEST-RETRY", first.date, { days: [first, second] });
  publicSite.persistMeeting(booking);
  const partial = await publicSite.acceptMeeting(booking);
  assert.equal(partial.ok, true);
  assert.equal(partial.meeting.zoomStatus, "partial");
  assert.equal(partial.meeting.days[0].zoomMeetingId, "existing");
  assert.deepEqual(calls.filter((call) => call.method === "POST").map((call) => call.date), [second.date]);
  failures.clear();
  const retry = await publicSite.acceptMeeting(booking);
  assert.equal(retry.meeting.zoomStatus, "created");
  assert.deepEqual(calls.filter((call) => call.method === "POST").map((call) => call.date), [second.date, second.date]);
  assert.equal(retry.meeting.days[0].zoomMeetingId, "existing");
  assert.equal((await publicSite.acceptMeeting(booking)).status, 409);
});

test("legacy single-day headline Zoom data remains ready", () => {
  const booking = meeting("ICT-M-TEST-LEGACY", "2035-03-20", { zoomMeeting: { id: "legacy" }, zoomJoinUrl: "https://zoom.example.test/legacy" });
  assert.equal(publicSite.bookingZoomReady(booking), true);
  booking.days[0].zoom = {};
  assert.equal(publicSite.bookingZoomReady(booking), true);
  booking.days.push({ date: "2035-03-21", startMinutes: 540, endMinutes: 600, time: "09:00", endTime: "10:00" });
  assert.equal(publicSite.bookingZoomReady(booking), false);
});

test("declining cancels every unique Zoom day and retains failed cancellations", async () => {
  const calls = zoomMock({ deletes: new Map([["second", 503]]) });
  const days = [
    { date: "2035-04-01", startMinutes: 540, endMinutes: 600, time: "09:00", endTime: "10:00", zoom: { meetingId: "first", joinUrl: "https://zoom.example.test/first" } },
    { date: "2035-04-02", startMinutes: 540, endMinutes: 600, time: "09:00", endTime: "10:00", zoom: { meetingId: "second", joinUrl: "https://zoom.example.test/second" } },
    { date: "2035-04-03", startMinutes: 540, endMinutes: 600, time: "09:00", endTime: "10:00", zoom: { meetingId: "third", joinUrl: "https://zoom.example.test/third" } }
  ];
  const booking = meeting("ICT-M-TEST-CANCEL", days[0].date, { status: "accepted", days, zoomMeeting: { id: "first" }, zoomJoinUrl: "https://zoom.example.test/first" });
  publicSite.persistMeeting(booking);
  const result = await publicSite.declineMeeting(booking, { notify: false });
  assert.equal(result.ok, true);
  assert.equal(result.cancelledZoom, false);
  assert.deepEqual(calls.filter((call) => call.method === "DELETE").map((call) => call.id), ["first", "second", "third"]);
  assert.equal(booking.days[0].zoom.cancelled, true);
  assert.equal(booking.days[1].zoom.joinUrl, "https://zoom.example.test/second");
  assert.equal(booking.days[2].zoom.cancelled, true);
  assert.equal(result.meeting.zoomStatus, "cancellation-failed");
  assert.deepEqual(result.meeting.zoomUncancelled.failures.map((entry) => entry.id), ["second"]);
});

test("Webometrics validates profile links and accepts legacy field names", () => {
  const value = { name: "Test Lecturer", email: "lecturer@example.test", department: "Pharmacy", topic: "scholar-update", description: "Please correct my profile.", profileUrl: "https://scholar.google.com/citations?user=test" };
  assert.equal(publicSite.validateUnitRequest("webometrics", value), null);
  assert.match(publicSite.validateUnitRequest("webometrics", { ...value, profileUrl: "" }), /profile link/i);
  assert.match(publicSite.validateUnitRequest("webometrics", { ...value, topic: "publication", profileUrl: "javascript:alert(1)" }), /valid Scholar or ORCID/i);
});

test("a portal ticket submits without payment and still requires face proof", async () => {
  global.fetch = nativeFetch;
  const reference = "ICT-TICKET-TEST";
  // Legacy-looking request fields are ignored; new tickets contain no such fields.
  await new Promise((resolve) => publicSite.server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${publicSite.server.address().port}`;
  const body = { registrationNumber: owner.registrationNumber, name: owner.fullName, issueId: "email", description: "Please help me change my portal email address.", paymentReference: reference };
  const post = (cookie = "") => nativeFetch(`${origin}/api/portal/tickets`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin, ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
  try {
    const denied = await post();
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).code, "FACE_REQUIRED");
    const payload = ["live3", owner.registrationNumber, owner.email, Date.now() + 60_000, "regression-nonce"].join("|");
    const session = `${owner.email}|${Date.now() + 60_000}`;
    const sign = (value) => require("node:crypto").createHmac("sha256", "bridge-test").update(value).digest("hex");
    const cookie = `ict_portal_face=${encodeURIComponent(`${payload}|${sign(payload)}`)}; ict_portal_session=${encodeURIComponent(`${session}|${sign(session)}`)}`;
    const response = await post(cookie);
    assert.equal(response.status, 201);
    const result = await response.json();
    assert.equal(result.ticket.issueLabel, "Change of email address");
    assert.equal(result.ticket.payment, undefined);
    assert.equal(result.ticket.paymentStatus, undefined);
    assert.equal(result.ticket.feeLabel, undefined);
    const stored = publicSite.tickets.find((ticket) => ticket.id === result.ticket.id);
    assert.equal(stored.issue.fee, undefined);
    assert.equal(stored.payment, undefined);
    assert.equal(stored.paymentStatus, undefined);
  } finally {
    await new Promise((resolve) => publicSite.server.close(resolve));
  }
});

test("malformed portal session cookies return signed-out rather than 500", async () => {
  global.fetch = nativeFetch;
  await new Promise((resolve) => publicSite.server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${publicSite.server.address().port}`;
  try {
    const malformed = `student@unn.edu.ng|${Date.now() + 60_000}|${"é".repeat(64)}`;
    for (const value of ["%E0%A4%A", encodeURIComponent(malformed)]) {
      const response = await nativeFetch(`${origin}/api/portal/session`, { headers: { Cookie: `ict_portal_session=${value}` } });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.configured, true);
      assert.equal(body.signedIn, false);
    }
  } finally {
    await new Promise((resolve) => publicSite.server.close(resolve));
  }
});

test("literal-null public requests return 400 rather than 500", async () => {
  global.fetch = nativeFetch;
  await new Promise((resolve) => publicSite.server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${publicSite.server.address().port}`;
  try {
    for (const route of ["/api/meetings", "/api/desk-requests/customer", "/api/portal/lookup", "/api/portal/tickets", "/api/portal/face/challenge"]) {
      const response = await nativeFetch(`${origin}${route}`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: "null" });
      assert.equal(response.status, 400, route);
      assert.match((await response.json()).error, /valid request/i);
    }
    for (const route of ["/api/payments/paystack/webhook", "/api/payments/paystack/verify/ICT-TEST", "/api/portal/payments", "/api/portal/payments/history", "/api/portal/payments/ICT-TEST", "/pay/ICT-TEST"]) {
      const removed = await nativeFetch(`${origin}${route}`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: "{}" });
      assert.equal(removed.status, 404, route);
      const removedText = await removed.text();
      if (route.startsWith("/api/")) assert.match(JSON.parse(removedText).error, /Not found/i);
      else assert.match(removedText, /page doesn’t exist/i);
    }
  } finally {
    await new Promise((resolve) => publicSite.server.close(resolve));
  }
});
