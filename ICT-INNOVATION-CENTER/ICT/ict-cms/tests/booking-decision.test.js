"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

// Exercise the real CMS decision route without touching Zoom, mail or Postgres.
// The bridge response is the website's post-acceptance booking; the DB row is
// deliberately the stale pre-acceptance version that caused this regression.
const root = path.join(__dirname, "..");
function mock(name, exports) {
  const file = require.resolve(path.join(root, name));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}

let row;
let decision;
let writes;
mock("db", {
  dbEnabled: () => true,
  getRequest: async () => row,
  patchRequest: async (_id, patch) => {
    writes.push(patch);
    row = { ...row, ...patch };
    return [row];
  },
  addRequestEvent: async () => []
});
mock("auth", { readSession: async () => ({ email: "officer@example.test", role: "admin" }) });
mock("bridge", {
  bridgeConfigured: () => true,
  decideBooking: async () => decision
});
const { handleApi } = require(path.join(root, "api"));

async function decide(action) {
  const body = Buffer.from(JSON.stringify({ action }));
  const request = {
    method: "POST",
    headers: { authorization: "Bearer test" },
    async *[Symbol.asyncIterator]() { yield body; }
  };
  const response = {
    writeHead(status) { this.status = status; },
    end(text) { this.body = JSON.parse(text); }
  };
  await handleApi(request, response, new URL("http://localhost/api/requests/TEST-M-1/decision"));
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body;
}

test("accept copies every created day from the website instead of restoring empty days", async () => {
  writes = [];
  row = {
    id: "TEST-M-1", kind: "meeting-booking", desk: "innovation", status: "approved",
    payload: { title: "Lecture", days: [
      { date: "2026-12-24", zoomJoinUrl: "" },
      { date: "2026-12-25", zoomJoinUrl: "" }
    ] }
  };
  const days = [
    { date: "2026-12-24", zoomMeetingId: "111", zoomJoinUrl: "https://zoom.example/111" },
    { date: "2026-12-25", zoomMeetingId: "222", zoomJoinUrl: "https://zoom.example/222" }
  ];
  decision = { meeting: {
    status: "accepted", zoomStatus: "created", zoomMeetingId: "111",
    zoomLink: days[0].zoomJoinUrl, days, dayCount: 2
  }, zoom: { created: true }, emailed: false };
  const result = await decide("accept");
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].payload.days, days);
  assert.equal(writes[0].payload.dayCount, 2);
  assert.equal(result.request.payload.days[1].zoomMeetingId, "222");
  assert.equal(result.emailed, false);
});

test("an accepted partial booking can retry missing Zoom days", async () => {
  writes = [];
  row = { id: "TEST-M-1", kind: "meeting-booking", desk: "innovation", status: "accepted", payload: { days: [
    { date: "2026-12-24", zoomMeetingId: "111", zoomJoinUrl: "https://zoom.example/111" },
    { date: "2026-12-25", zoomMeetingId: "", zoomJoinUrl: "" }
  ] } };
  decision = { meeting: { status: "accepted", zoomStatus: "created", days: [
    { date: "2026-12-24", zoomMeetingId: "111", zoomJoinUrl: "https://zoom.example/111" },
    { date: "2026-12-25", zoomMeetingId: "222", zoomJoinUrl: "https://zoom.example/222" }
  ] }, zoom: { created: true } };
  const result = await decide("accept");
  assert.equal(result.request.status, "accepted");
  assert.equal(result.request.payload.days[1].zoomMeetingId, "222");
});

test("an accepted booking with all links refuses a duplicate retry", async () => {
  row = { id: "TEST-M-1", kind: "meeting-booking", desk: "innovation", status: "accepted", payload: { days: [
    { date: "2026-12-24", zoomMeetingId: "111", zoomJoinUrl: "https://zoom.example/111" }
  ] } };
  const body = Buffer.from(JSON.stringify({ action: "accept" }));
  const request = { method: "POST", headers: { authorization: "Bearer test" }, async *[Symbol.asyncIterator]() { yield body; } };
  const response = { writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
  await handleApi(request, response, new URL("http://localhost/api/requests/TEST-M-1/decision"));
  assert.equal(response.status, 409);
  assert.match(response.body.error, /already been accepted/i);
});

test("declining an accepted booking with no Zoom room does not claim cancellation failed", async () => {
  writes = [];
  row = { id: "TEST-M-1", kind: "meeting-booking", desk: "innovation", status: "accepted", payload: { zoomStatus: "recorded", days: [{ date: "2026-12-24", zoomMeetingId: "", zoomJoinUrl: "" }] } };
  decision = { meeting: { status: "declined", zoomStatus: "none", days: [{ date: "2026-12-24", zoomMeetingId: "", zoomJoinUrl: "" }] }, emailed: false };
  const result = await decide("decline");
  assert.equal(result.request.payload.zoomStatus, "none");
  assert.equal(result.request.payload.clientNotified, false);
});

test("declining keeps a failed Zoom cancellation visible", async () => {
  writes = [];
  row = { id: "TEST-M-1", kind: "meeting-booking", desk: "innovation", status: "accepted", payload: { zoomStatus: "created", zoomMeetingId: "111", days: [] } };
  decision = { meeting: { status: "declined", zoomStatus: "cancellation-failed", zoomMeetingId: "111", zoomUncancelled: { id: "111", failures: [{ id: "111" }] } }, emailed: true };
  const result = await decide("decline");
  assert.equal(result.request.payload.zoomStatus, "cancellation-failed");
  assert.equal(result.request.payload.zoomUncancelled.id, "111");
  assert.equal(result.request.payload.clientNotified, true);
});

test("legacy single-day decision without a days list keeps existing days", async () => {
  writes = [];
  row = { id: "TEST-M-1", kind: "meeting-booking", desk: "innovation", status: "approved",
    payload: { days: [{ date: "2026-12-24", zoomJoinUrl: "" }] } };
  decision = { meeting: { zoomStatus: "created", zoomMeetingId: "111", zoomLink: "https://zoom.example/111" } };
  await decide("accept");
  assert.deepEqual(writes[0].payload.days, [{ date: "2026-12-24", zoomJoinUrl: "" }]);
});
