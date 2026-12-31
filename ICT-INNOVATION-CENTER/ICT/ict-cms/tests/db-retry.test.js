"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");

const db = require("../db");
const originalFetch = global.fetch;
const originalUrl = process.env.SUPABASE_URL;
const originalKey = process.env.SUPABASE_SECRET_KEY;
process.env.SUPABASE_URL = "https://database.example.test";
process.env.SUPABASE_SECRET_KEY = "test-key";

test.after(() => {
  global.fetch = originalFetch;
  if (originalUrl === undefined) delete process.env.SUPABASE_URL;
  else process.env.SUPABASE_URL = originalUrl;
  if (originalKey === undefined) delete process.env.SUPABASE_SECRET_KEY;
  else process.env.SUPABASE_SECRET_KEY = originalKey;
});

test("CMS retries one transient database read failure", async () => {
  let attempts = 0;
  global.fetch = async () => {
    attempts += 1;
    if (attempts === 1) throw new TypeError("temporary fetch failure");
    return new Response("[]", { status: 200 });
  };

  assert.deepEqual(await db.dbPing(), { ok: true });
  assert.equal(attempts, 2);
});

test("Webometrics queries include legacy Metrics records", async () => {
  let requested;
  global.fetch = async (url) => { requested = new URL(url); return new Response("[]", { status: 200 }); };
  await db.listRequests({ desk: "webometrics" });
  assert.equal(requested.searchParams.get("or"), "(desk.eq.webometrics,desk.eq.metrics)");
  await db.listRequests({ desk: "metrics" });
  assert.equal(requested.searchParams.get("or"), "(desk.eq.webometrics,desk.eq.metrics)");
});

test("approval counts exclude direct Portal reports but include new outside bookings", async () => {
  global.fetch = async () => new Response(JSON.stringify([
    { desk: "portal", kind: "portal-ticket", status: "new", payload: {} },
    { desk: "portal", kind: "portal-registration", status: "new", payload: {} },
    { desk: "innovation", kind: "meeting-booking", status: "new", payload: { meetingType: "facility" } },
    { desk: "innovation", kind: "meeting-booking", status: "new", payload: { meetingType: "outside", paymentStatus: "paid" } },
    { desk: "innovation", kind: "meeting-booking", status: "new", payload: { meetingType: "outside", paymentStatus: "pending" } },
    { desk: "innovation", kind: "meeting-booking", status: "approved", payload: { meetingType: "outside", paymentStatus: "failed" } },
    { desk: "innovation", kind: "meeting-booking", status: "accepted", payload: { meetingType: "outside", paymentStatus: "paid" } }
  ]), { status: 200 });
  assert.deepEqual(await db.unapprovedMeetingCounts(), { innovation: 3 });
  assert.deepEqual(await db.hiddenRequestCounts(), { innovation: { new: 3 } });
});

test("request counts combine legacy Metrics and Webometrics desks", async () => {
  global.fetch = async () => new Response(JSON.stringify([
    { desk: "metrics", status: "new" }, { desk: "webometrics", status: "new" }, { desk: "webometrics", status: "closed" }
  ]), { status: 200 });
  assert.deepEqual(await db.requestCounts(), { webometrics: { new: 2, closed: 1 } });
});

test("CMS still reports a database outage after its read retry", async () => {
  let attempts = 0;
  global.fetch = async () => {
    attempts += 1;
    throw new TypeError("database offline");
  };

  assert.deepEqual(await db.dbPing(), {
    ok: false,
    reason: "The database could not be reached."
  });
  assert.equal(attempts, 2);
});
