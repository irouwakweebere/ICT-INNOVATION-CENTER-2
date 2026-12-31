"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const root = path.join(__dirname, "..");
const { canonicalDesk, hiddenFromDesk } = require("../request-policy");

function mock(name, exports) {
  const file = require.resolve(path.join(root, name));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}

let session = { email: "officer@example.test", role: "editor", desk: "portal" };
let rows = [];
let patches = [];
let events = [];
let reply;
let requestedDesk;
let replied;
let decision;

mock("db", {
  dbEnabled: () => true,
  dbLabel: () => "test database",
  dbPing: async () => ({ ok: true }),
  countCmsUsers: async () => 1,
  listRequests: async ({ desk } = {}) => {
    requestedDesk = desk;
    return rows.filter((row) => !desk || canonicalDesk(row.desk) === desk);
  },
  getRequest: async (id) => rows.find((row) => row.id === id) || null,
  listRequestEvents: async (id) => events.filter((event) => event.requestId === id),
  patchRequest: async (id, patch) => {
    patches.push({ id, patch });
    const index = rows.findIndex((row) => row.id === id);
    rows[index] = { ...rows[index], ...patch };
    return [rows[index]];
  },
  addRequestEvent: async (event) => { events.push(event); return [event]; },
  requestCounts: async () => rows.reduce((counts, row) => {
    const desk = canonicalDesk(row.desk);
    counts[desk] = counts[desk] || {};
    counts[desk][row.status] = (counts[desk][row.status] || 0) + 1;
    return counts;
  }, {}),
  hiddenRequestCounts: async () => rows.filter(hiddenFromDesk).reduce((counts, row) => {
    const desk = canonicalDesk(row.desk);
    counts[desk] = counts[desk] || {};
    counts[desk][row.status] = (counts[desk][row.status] || 0) + 1;
    return counts;
  }, {})
});
mock("auth", { readSession: async () => session });
mock("bridge", {
  bridgeConfigured: () => true,
  replyToDeskRequest: async (id, body) => { replied = { id, body }; return reply; },
  decideBooking: async (id, body) => {
    decision = { id, body };
    return { meeting: { id, status: "approved", approvedBy: body.author }, emailed: false };
  }
});
const { handleApi } = require("../api");

async function call(method, route, body) {
  const bytes = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const request = { method, headers: { authorization: "Bearer test" }, async *[Symbol.asyncIterator]() { if (bytes) yield bytes; } };
  const response = { writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
  await handleApi(request, response, new URL(`http://localhost/api/${route}`));
  return response;
}

function reset() { rows = []; patches = []; events = []; reply = null; replied = null; decision = null; requestedDesk = undefined; }

function row(id, desk, kind, status, payload = {}) { return { id, desk, kind, status, payload }; }

test("Portal officers see new and released tickets directly in their queue", async () => {
  reset();
  session = { email: "officer@example.test", role: "editor", desk: "portal" };
  rows = [row("REG", "portal", "portal-registration", "new"), row("TICKET", "portal", "portal-ticket", "new"), row("RELEASED", "portal", "portal-ticket", "in-progress")];
  const list = await call("GET", "requests");
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.requests.map((item) => item.id), ["REG", "TICKET", "RELEASED"]);
  assert.equal((await call("GET", "requests/TICKET")).status, 200);
  assert.equal((await call("GET", "requests?desk=innovation")).status, 403);
});

test("Innovation overview holds new outside bookings for staff approval", async () => {
  reset();
  session = { email: "officer@example.test", role: "editor", desk: "innovation" };
  rows = [
    row("FACILITY", "innovation", "meeting-booking", "new", { meetingType: "facility" }),
    row("UNPAID", "innovation", "meeting-booking", "new", { meetingType: "outside", paymentStatus: "pending" }),
    row("FAILED", "innovation", "meeting-booking", "approved", { meetingType: "outside", paymentStatus: "failed" }),
    row("PAID", "innovation", "meeting-booking", "approved", { meetingType: "outside", paymentStatus: "paid" }),
    row("ACCEPTED", "innovation", "meeting-booking", "accepted", { meetingType: "facility" })
  ];
  const overview = await call("GET", "overview");
  assert.equal(overview.status, 200);
  assert.deepEqual(overview.body.counts, { innovation: { approved: 2, accepted: 1 } });
  assert.equal(overview.body.totals.new, 0);
  assert.equal(overview.body.totals.approved, 2);
  assert.equal((await call("GET", "requests/FAILED")).status, 200);
  assert.equal((await call("GET", "requests/UNPAID")).status, 404);
  session = { email: "admin@example.test", role: "admin" };
  const admin = await call("GET", "overview");
  assert.equal(admin.body.totals.new, 2);
  assert.equal(admin.body.totals.approved, 2);
});

test("admin Metrics alias uses the canonical Webometrics desk", async () => {
  reset();
  session = { email: "admin@example.test", role: "admin" };
  rows = [row("OLD", "metrics", "unit-request:metrics", "new"), row("NEW", "webometrics", "unit-request:webometrics", "new")];
  const result = await call("GET", "requests?desk=metrics");
  assert.equal(result.status, 200);
  assert.equal(requestedDesk, "webometrics");
  assert.equal(result.body.scope.desk, "webometrics");
  assert.equal(result.body.requests.length, 2);
});

test("website replies retain the typed address and the public message history", async () => {
  reset();
  session = { email: "website@example.test", role: "editor", desk: "website" };
  rows = [row("WEBSITE", "website", "unit-request:website", "new", { fullName: "Student" })];
  const messages = [{ from: session.email, text: "Your account is ready." }];
  reply = { request: { messages, status: "in-progress" } };
  const result = await call("POST", "requests/WEBSITE/reply", { message: "Your account is ready.", to: "student@example.test" });
  assert.equal(result.status, 200);
  assert.equal(replied.body.to, "student@example.test");
  assert.deepEqual(patches[0].patch, { payload: { fullName: "Student", messages, deliveryEmail: "student@example.test" }, status: "in-progress" });
  assert.equal(result.body.request.contact, "student@example.test");
  assert.equal(events[0].kind, "reply");
});

test("an admin/Dean Portal reply is refused because that view is read-only", async () => {
  reset();
  session = { email: "director@example.test", role: "admin" };
  rows = [row("TICKET", "portal", "portal-ticket", "new", { student: { fullName: "Student", email: "student@unn.edu.ng" } })];
  const result = await call("POST", "requests/TICKET/reply", { message: "We are reviewing your ticket." });
  assert.equal(result.status, 403);
  assert.equal(replied, null);
  assert.equal(patches.length, 0);
});



test("director reviewer sees every unit, including held-back requests and responses", async () => {
  reset();
  session = { email: "director@example.test", role: "director", desk: null };
  rows = [
    row("PORTAL", "portal", "portal-ticket", "new", { messages: [{ text: "Portal response" }] }),
    row("WEBSITE", "website", "unit-request:website", "new", { messages: [{ text: "Website response" }] }),
    row("BOOKING", "innovation", "meeting-booking", "new", { meetingType: "facility" })
  ];
  events = [{ requestId: "WEBSITE", kind: "reply", detail: "Response sent", author: "website@example.test" }];
  const list = await call("GET", "requests");
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.requests.map((item) => item.id), ["PORTAL", "WEBSITE", "BOOKING"]);
  assert.equal(requestedDesk, null);
  const detail = await call("GET", "requests/WEBSITE");
  assert.equal(detail.status, 200);
  assert.equal(detail.body.request.payload.messages[0].text, "Website response");
  assert.equal(detail.body.events[0].detail, "Response sent");
  const overview = await call("GET", "overview");
  assert.equal(overview.status, 200);
  assert.equal(overview.body.totals.new, 3);
  assert.equal(overview.body.counts.website.new, 1);
});

test("director reviewer is read-only outside Innovation on every mutation route", async () => {
  reset();
  session = { email: "director@example.test", role: "director", desk: null };
  rows = [row("WEBSITE", "website", "unit-request:website", "new", { fullName: "Student" })];
  for (const [method, route, body] of [
    ["PATCH", "requests/WEBSITE", { note: "not allowed" }],
    ["POST", "requests/WEBSITE/reply", { message: "not allowed", to: "student@example.test" }],
    ["POST", "requests/WEBSITE/events", { detail: "not allowed" }]
  ]) {
    const result = await call(method, route, body);
    assert.equal(result.status, 403, route);
    assert.equal(result.body.code, "DIRECTOR_READ_ONLY");
  }
  assert.equal(replied, null);
  assert.equal(decision, null);
  assert.equal(patches.length, 0);
  assert.equal(events.length, 0);
});

test("director reviewer can edit Innovation requests and approve Innovation bookings", async () => {
  reset();
  session = { email: "director@example.test", role: "director", desk: null };
  rows = [
    row("INNOVATION", "innovation", "unit-request:innovation", "new", { fullName: "Visitor" }),
    row("BOOKING", "innovation", "meeting-booking", "new", { meetingType: "facility" })
  ];
  const patched = await call("PATCH", "requests/INNOVATION", { note: "Innovation review" });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patches[0].patch.note, "Innovation review");

  reply = { request: { messages: [{ text: "Innovation response" }], status: "in-progress" } };
  const repliedResult = await call("POST", "requests/INNOVATION/reply", { message: "Innovation response", to: "visitor@example.test" });
  assert.equal(repliedResult.status, 200, JSON.stringify(repliedResult.body));
  assert.equal(replied.body.to, "visitor@example.test");

  const approved = await call("POST", "requests/BOOKING/decision", { action: "approve", note: "Approved" });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(decision.body.action, "approve");
  assert.equal(approved.body.request.status, "approved");
});


test("Portal registration replies use the validated stored UNN address", async () => {
  reset();
  session = { email: "portal@example.test", role: "editor", desk: "portal" };
  rows = [row("REGISTRATION", "portal", "portal-registration", "new", {
    fullName: "Student",
    requestedEmail: "student@unn.edu.ng"
  })];
  reply = { request: { messages: [{ text: "Registration reviewed" }], status: "in-progress" } };
  const result = await call("POST", "requests/REGISTRATION/reply", { message: "Registration reviewed" });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(replied.body.to, "student@unn.edu.ng");
  assert.equal(patches[0].patch.payload.requestedEmail, "student@unn.edu.ng");

  reset();
  session = { email: "portal@example.test", role: "editor", desk: "portal" };
  rows = [row("REGISTRATION", "portal", "portal-registration", "new", {
    fullName: "Student",
    requestedEmail: "student@gmail.com"
  })];
  const rejected = await call("POST", "requests/REGISTRATION/reply", { message: "Do not send externally." });
  assert.equal(rejected.status, 403);
  assert.equal(rejected.body.code, "UNN_EMAIL_REQUIRED");
  assert.equal(rejected.body.websiteUnitPath, "/?page=website");
  assert.equal(replied, null);
});


test("Portal next-step replies prefer a stored UNN address over a personal one", async () => {
  reset();
  session = { email: "portal@example.test", role: "editor", desk: "portal" };
  rows = [row("TICKET", "portal", "portal-ticket", "new", {
    issueId: "email",
    issueLabel: "Email support",
    requestedEmail: "student@unn.edu.ng",
    student: { fullName: "Student", email: "student@gmail.com" }
  })];
  reply = {
    request: { messages: [{ text: "Visit instructions" }], status: "in-progress" },
    emailed: false,
    channel: "file"
  };
  const result = await call("POST", "requests/TICKET/portal-next-step", {
    action: "visit", mode: "send", message: "Visit instructions"
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(replied.body.to, "student@unn.edu.ng");
});
