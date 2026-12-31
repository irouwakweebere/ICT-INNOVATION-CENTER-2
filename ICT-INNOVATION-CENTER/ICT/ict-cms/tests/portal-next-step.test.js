"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const root = path.join(__dirname, "..");
function mock(name, exports) {
  const file = require.resolve(path.join(root, name));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}

let session;
let row;
let bridgeBody;
let patches;
let events;
let accountRow;
let createdAccount;
let approvedAccount;

mock("db", {
  dbEnabled: () => true,
  dbLabel: () => "test database",
  dbPing: async () => ({ ok: true }),
  listUnits: async () => [{ id: "portal", name: "Portal" }, { id: "innovation", name: "Innovation" }],
  findCmsUserByEmail: async () => null,
  createCmsUser: async (input) => {
    createdAccount = input;
    return [{ id: "account-new", ...input }];
  },
  findCmsUserById: async () => accountRow || null,
  approveCmsUser: async (id, input) => {
    approvedAccount = input;
    return [{ id, ...accountRow, ...input, status: "active" }];
  },
  listCmsUsers: async () => [],
  getRequest: async () => row,
  listRequestEvents: async () => events,
  patchRequest: async (id, patch) => {
    patches.push({ id, patch });
    row = { ...row, ...patch };
    return [row];
  },
  addRequestEvent: async (event) => { events.push(event); return [event]; }
});
mock("auth", { readSession: async () => session, hashPassword: (value) => `hashed-${value}` });
mock("bridge", {
  bridgeConfigured: () => true,
  bridgeProblem: () => "",
  replyToDeskRequest: async (id, body) => {
    bridgeBody = { id, body };
    const messages = body.close
      ? ((row.payload && row.payload.messages) || [])
      : [...((row.payload && row.payload.messages) || []), { from: body.author, text: body.message, nextStep: body.nextStep }];
    return {
      request: { id, status: body.close ? "closed" : (body.status || "in-progress"), messages },
      ...(body.close ? { closed: true, done: true } : {}),
      emailed: false,
      channel: "file",
      deliveryError: "Saved locally; no email was sent."
    };
  },
  BridgeError: class BridgeError extends Error {}
});
const { handleApi } = require("../api");

function ticketRow() {
  return {
    id: "ICT-P-TEST-1",
    kind: "portal-ticket",
    desk: "portal",
    status: "new",
    created_at: "2026-12-28T10:00:00.000Z",
    updated_at: "2026-12-28T10:00:00.000Z",
    payload: {
      issueId: "email",
      issueLabel: "Change of email address",
      fee: 2000,
      student: { fullName: "Test Student", email: "student@unn.edu.ng" },
      messages: []
    }
  };
}

async function call(method, route, body) {
  const bytes = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const request = {
    method,
    headers: { authorization: "Bearer test" },
    async *[Symbol.asyncIterator]() { if (bytes) yield bytes; }
  };
  const response = {
    writeHead(status) { this.status = status; },
    end(text) { this.body = JSON.parse(text); }
  };
  await handleApi(request, response, new URL(`http://localhost/api/${route}`));
  return response;
}

function reset(role = "editor", desk = "portal") {
  session = { email: `${role}@example.test`, role, desk };
  row = ticketRow();
  bridgeBody = null;
  patches = [];
  events = [];
}

test("Portal staff receive editable Visit and Payment drafts; reviewers do not", async () => {
  reset();
  const staff = await call("GET", "requests/ICT-P-TEST-1");
  assert.equal(staff.status, 200);
  assert.match(staff.body.nextSteps.payment.message, /payment instruction/);
  assert.doesNotMatch(staff.body.nextSteps.payment.message, /OPAY|8129510394|₦|2,000/);
  assert.match(staff.body.nextSteps.visit.message, /come to the ICT Innovation Center/);

  reset("admin", null);
  const dean = await call("GET", "requests/ICT-P-TEST-1");
  assert.equal(dean.status, 200);
  assert.equal(dean.body.nextSteps, null);
});

test("legacy ticket amounts never become a staff instruction", async () => {
  reset();
  row.payload.issueId = "unknown-legacy-issue";
  row.payload.issueLabel = "Legacy service";
  row.payload.fee = 999999;
  const result = await call("GET", "requests/ICT-P-TEST-1");
  assert.equal(result.status, 200);
  assert.doesNotMatch(result.body.nextSteps.payment.message, /999,999|₦0/);
});

test("draft saving is persistent and separate from sending", async () => {
  reset();
  const edited = "Please come to the Portal Unit with your student ID.";
  const draft = await call("POST", "requests/ICT-P-TEST-1/portal-next-step", { action: "visit", message: edited, mode: "draft" });
  assert.equal(draft.status, 200, JSON.stringify(draft.body));
  assert.equal(bridgeBody, null);
  assert.equal(draft.body.saved, true);
  assert.equal(draft.body.sent, false);
  assert.equal(row.status, "new");
  assert.equal(row.payload.drafts.visit.message, edited);
  assert.equal(patches.length, 1);
  assert.equal(patches[0].patch.status, undefined);

  const reopened = await call("GET", "requests/ICT-P-TEST-1");
  assert.equal(reopened.body.nextSteps.visit.message, edited);
  assert.equal(reopened.body.nextSteps.visit.draft.status, "draft");

  const sent = await call("POST", "requests/ICT-P-TEST-1/portal-next-step", { action: "visit", message: edited, to: "student@unn.edu.ng", mode: "send" });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(bridgeBody.body.message, edited);
  assert.equal(bridgeBody.body.nextStep, "visit");
  assert.equal(bridgeBody.body.close, undefined);
  assert.equal(sent.body.sent, true);
  assert.equal(sent.body.emailed, false);
  assert.equal(row.status, "in-progress");
  assert.equal(row.payload.messages.at(-1).nextStep, "visit");
});

test("sending rejects missing, personal, external, and malformed addresses", async () => {
  reset();
  const message = "Please contact the student.";
  for (const [to, status] of [["student@gmail.com", 403], ["student@unn.edu.ng.evil.test", 403], ["not-an-email", 400]]) {
    bridgeBody = null;
    const result = await call("POST", "requests/ICT-P-TEST-1/portal-next-step", { action: "visit", message, to, mode: "send" });
    assert.equal(result.status, status, to);
    assert.equal(result.body.code, "UNN_EMAIL_REQUIRED");
    assert.equal(result.body.websiteUnitPath, "/?page=website");
    assert.equal(bridgeBody, null, to);
  }
  row.payload.student.email = "";
  const missing = await call("POST", "requests/ICT-P-TEST-1/portal-next-step", { action: "visit", message, mode: "send" });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.code, "UNN_EMAIL_REQUIRED");
  assert.equal(missing.body.websiteUnitPath, "/?page=website");
});

test("Done closes without email and can also send a reviewed resolution", async () => {
  reset();
  const closed = await call("POST", "requests/ICT-P-TEST-1/portal-next-step", { action: "done", mode: "close" });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal(bridgeBody.body.close, true);
  assert.equal(bridgeBody.body.message, undefined);
  assert.equal(bridgeBody.body.to, undefined);
  assert.equal(closed.body.done, true);
  assert.equal(closed.body.closed, true);
  assert.equal(closed.body.sent, false);
  assert.equal(row.status, "closed");
  assert.equal(row.payload.outcome, "done");
  assert.ok(row.payload.resolvedAt);

  reset();
  const resolution = "Your issue is resolved. You may try the Portal again.";
  const sent = await call("POST", "requests/ICT-P-TEST-1/portal-next-step", { action: "done", message: resolution, to: "student@unn.edu.ng", mode: "send" });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(bridgeBody.body.message, resolution);
  assert.equal(bridgeBody.body.nextStep, "done");
  assert.equal(row.status, "closed");
  assert.equal(row.payload.outcome, "done");
});

test("only Portal editors can use next-step actions", async () => {
  for (const role of ["admin", "dean", "hod", "director"]) {
    reset(role, role === "admin" ? null : "portal");
    const denied = await call("POST", "requests/ICT-P-TEST-1/portal-next-step", { action: "visit", message: "Reviewer must not send this.", mode: "send" });
    assert.equal(denied.status, 403, role);
    assert.equal(bridgeBody, null, role);
  }
  reset("editor", "innovation");
  const otherDesk = await call("POST", "requests/ICT-P-TEST-1/portal-next-step", { action: "visit", message: "Wrong desk", mode: "send" });
  assert.equal(otherDesk.status, 403);
});

test("administrators can provision Portal editors and read-only reviewers", async () => {
  reset("admin", null);
  const editor = await call("POST", "accounts", {
    name: "Portal Officer", email: "portal-officer@example.test", password: "long-enough-password", role: "editor", desk: "portal"
  });
  assert.equal(editor.status, 201, JSON.stringify(editor.body));
  assert.equal(createdAccount.role, "editor");
  assert.equal(createdAccount.desk, "portal");

  const reviewer = await call("POST", "accounts", {
    name: "Dean Reviewer", email: "dean-reviewer@example.test", password: "long-enough-password", role: "dean"
  });
  assert.equal(reviewer.status, 201, JSON.stringify(reviewer.body));
  assert.equal(createdAccount.role, "dean");
  assert.equal(createdAccount.desk, "portal");

  const director = await call("POST", "accounts", {
    name: "Director Reviewer", email: "director-reviewer@example.test", password: "long-enough-password", role: "director"
  });
  assert.equal(director.status, 201, JSON.stringify(director.body));
  assert.equal(createdAccount.role, "director");
  assert.equal(createdAccount.desk, null);

  accountRow = { id: "pending-reviewer", email: "hod@example.test", name: "HOD", status: "pending", requested_role: "hod", requested_desk: "portal" };
  const approved = await call("POST", "registrations/pending-reviewer/approve", { role: "hod", desk: "hod" });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approvedAccount.role, "hod");
  assert.equal(approvedAccount.desk, "portal");
  assert.equal(approved.body.approved.desk, "portal");
});

test("Dean/HOD mutation routes remain read-only even when called directly", async () => {
  for (const role of ["admin", "dean", "hod", "director"]) {
    reset(role, role === "admin" ? null : "portal");
    const attempts = [
      ["PATCH", "requests/ICT-P-TEST-1", { status: "closed" }],
      ["POST", "requests/ICT-P-TEST-1/reply", { message: "Reviewer reply" }],
      ["POST", "requests/ICT-P-TEST-1/events", { detail: "Reviewer event" }],
      ["POST", "requests/ICT-P-TEST-1/decision", { action: "approve" }]
    ];
    for (const [method, route, body] of attempts) {
      const result = await call(method, route, body);
      assert.equal(result.status, 403, `${role} ${method} ${route}`);
    }
    assert.equal(patches.length, 0, role);
    assert.equal(events.length, 0, role);
    assert.equal(bridgeBody, null, role);
  }
});
