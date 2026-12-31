"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ict-portal-staff-flow-"));
const owner = { registrationNumber: "2025/999998", fullName: "Staff Flow Student", email: "staff-flow@unn.edu.ng", department: "Computer Science", faculty: "Science", level: "300", gender: "Female", phone: "08012345678", photo: "test-roster/synthetic-face-test.jpg" };
const ownerFile = path.join(dataDir, "owner.json");
fs.writeFileSync(ownerFile, JSON.stringify(owner));
const bridgeToken = `bridge-${crypto.randomBytes(12).toString("hex")}`;
const keys = ["DATA_DIR", "EMAIL_MODE", "SUPABASE_URL", "SUPABASE_SECRET_KEY", "INTERNAL_BRIDGE_TOKEN", "PORTAL_OWNER_RECORD_FILE", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "PUBLIC_SITE_URL"];
const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
Object.assign(process.env, { DATA_DIR: dataDir, EMAIL_MODE: "file", SUPABASE_URL: "", SUPABASE_SECRET_KEY: "", INTERNAL_BRIDGE_TOKEN: bridgeToken, PORTAL_OWNER_RECORD_FILE: ownerFile, GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "", PUBLIC_SITE_URL: "" });
const nativeFetch = global.fetch;
const site = require("../server");
let origin;

async function request(route, method = "GET", body) {
  const headers = { Origin: origin };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await nativeFetch(`${origin}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { json = null; }
  return { response, text, json };
}

function faceCookie() {
  const payload = ["live3", owner.registrationNumber, owner.email, Date.now() + 60_000, "staff-flow-nonce"].join("|");
  const signature = crypto.createHmac("sha256", bridgeToken).update(payload).digest("hex");
  return `ict_portal_face=${encodeURIComponent(`${payload}|${signature}`)}`;
}

test.before(async () => {
  await new Promise((resolve) => site.server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${site.server.address().port}`;
});

test.after(async () => {
  global.fetch = nativeFetch;
  await new Promise((resolve) => site.server.close(resolve));
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("public issue data exposes only student-facing labels", async () => {
  const { response, json } = await request("/api/portal/issues");
  assert.equal(response.status, 200);
  assert.ok(Array.isArray(json.issues));
  assert.ok(json.issues.length > 0);
  for (const issue of json.issues) {
    assert.deepEqual(Object.keys(issue).sort(), ["id", "label", "summary"]);
    assert.equal(JSON.stringify(issue).includes("₦"), false);
    assert.equal(JSON.stringify(issue).includes("8129510394"), false);
  }
  assert.equal(json.issues.find((issue) => issue.id === "extra-unit").fee, undefined);
  assert.equal(json.accountNumber, undefined);
  assert.equal(JSON.stringify(json).includes("8129510394"), false);
});

test("Portal creation needs face proof and has no public payment gate", async () => {
  const body = { registrationNumber: owner.registrationNumber, name: owner.fullName, issueId: "email", description: "Please change the email on my Portal account.", amount: 1, paymentReference: "USER-SUPPLIED-FAKE", paymentReference2: "ICT-USER-FAKE" };
  const denied = await request("/api/portal/tickets", "POST", body);
  assert.equal(denied.response.status, 403);
  assert.equal(denied.json.code, "FACE_REQUIRED");

  const created = await nativeFetch(`${origin}/api/portal/tickets`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, Cookie: faceCookie() },
    body: JSON.stringify(body)
  });
  assert.equal(created.status, 201);
  const result = await created.json();
  assert.equal(result.ticket.payment, undefined);
  assert.equal(result.ticket.feeLabel, undefined);
  assert.equal(result.ticket.accountNumber, undefined);
  assert.equal(result.ticket.paymentReference, undefined);
  const stored = site.tickets.find((ticket) => ticket.id === result.ticket.id);
  assert.equal(stored.issue.fee, undefined);
  assert.equal(stored.accountNumber, undefined);
  assert.equal(stored.payment, undefined);
  assert.equal(stored.paymentStatus, undefined);
  assert.equal(stored.student.email, owner.email);

  // The bridge transports the reviewed message; it does not invent one.
  const reviewedMessage = "Please come to the Portal Unit with your student ID.";
  const instruction = await nativeFetch(`${origin}/api/desk-requests/${result.ticket.id}/reply`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, Authorization: `Bearer ${bridgeToken}` },
    body: JSON.stringify({ message: reviewedMessage, to: owner.email, status: "in-progress", outcome: "visit", nextStep: "visit" })
  });
  const instructionText = await instruction.text();
  assert.equal(instruction.status, 200, instructionText);
  const instructionBody = JSON.parse(instructionText);
  assert.equal(instructionBody.emailed, false);
  assert.equal(instructionBody.channel, "file");
  const withInstruction = site.tickets.find((ticket) => ticket.id === result.ticket.id);
  assert.equal(withInstruction.messages.at(-1).text, reviewedMessage);
  assert.equal(withInstruction.messages.at(-1).nextStep, "visit");
  assert.equal(withInstruction.messages.at(-1).deliveryStatus, "saved-locally");
  assert.equal(withInstruction.payment, undefined);
  assert.equal(withInstruction.paymentStatus, undefined);
  assert.equal(withInstruction.accountNumber, undefined);

  const reply = (body) => nativeFetch(`${origin}/api/desk-requests/${result.ticket.id}/reply`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, Authorization: `Bearer ${bridgeToken}` },
    body: JSON.stringify(body)
  });
  const external = await reply({ message: "Do not send this externally.", to: "student@gmail.com", nextStep: "visit" });
  assert.equal(external.status, 403);
  assert.equal((await external.json()).code, "UNN_EMAIL_REQUIRED");

  const savedEmail = withInstruction.student.email;
  withInstruction.student.email = "";
  const missing = await reply({ message: "No address is available.", nextStep: "visit" });
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).websiteUnitPath, "/?page=website");
  withInstruction.student.email = savedEmail;

  const closed = await reply({ close: true, status: "closed", outcome: "done" });
  const closedText = await closed.text();
  assert.equal(closed.status, 200, closedText);
  const closedBody = JSON.parse(closedText);
  assert.equal(closedBody.closed, true);
  assert.equal(closedBody.emailed, false);
  assert.equal(withInstruction.status, "closed");
  assert.equal(withInstruction.outcome, "done");
  assert.ok(withInstruction.resolvedAt);
});

test("outside bookings persist for staff review without starting checkout", async () => {
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const date = [
    tomorrow.getFullYear(),
    String(tomorrow.getMonth() + 1).padStart(2, "0"),
    String(tomorrow.getDate()).padStart(2, "0")
  ].join("-");
  const body = {
    meetingType: "outside",
    bookingType: "meeting",
    name: "Outside Visitor",
    email: "outside@example.test",
    phone: "08012345678",
    gender: "Female",
    department: "Computer Science",
    location: "Benin City",
    description: "Please visit my office.",
    date,
    time: "10:00",
    endTime: "11:00",
    selectedDates: [date],
    days: [{ date, time: "10:00", endTime: "11:00" }]
  };
  const before = site.meetings.length;
  const result = await request("/api/meetings", "POST", body);
  assert.equal(result.response.status, 201, result.text);
  assert.equal(result.json.payment, undefined);
  assert.equal(site.meetings.length, before + 1);
  const meeting = site.meetings.at(-1);
  assert.equal(meeting.meetingType, "outside");
  assert.equal(meeting.status, "pending");
  assert.equal(meeting.approvedBy, undefined);
  assert.equal(meeting.paymentStatus, undefined);
  assert.equal(meeting.paymentReference, undefined);
});
