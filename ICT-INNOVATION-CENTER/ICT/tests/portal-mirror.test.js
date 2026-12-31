"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ict-portal-mirror-"));
const recordsFile = path.join(dataDir, "students.json");
fs.writeFileSync(recordsFile, "[]");
const keys = ["DATA_DIR", "EMAIL_MODE", "STUDENT_RECORDS_FILE", "SUPABASE_URL", "SUPABASE_SECRET_KEY", "PORTAL_OWNER_RECORD_FILE"];
const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
Object.assign(process.env, {
  DATA_DIR: dataDir,
  EMAIL_MODE: "file",
  STUDENT_RECORDS_FILE: recordsFile,
  SUPABASE_URL: "",
  SUPABASE_SECRET_KEY: "",
  PORTAL_OWNER_RECORD_FILE: ""
});

const db = require("../db");
const original = {
  dbEnabled: db.dbEnabled,
  getRequest: db.getRequest,
  saveRequest: db.saveRequest
};
const saved = [];
let current = null;
db.dbEnabled = () => true;
db.getRequest = async () => current;
db.saveRequest = async (row) => {
  saved.push(row);
  current = { ...row };
  return [row];
};
const site = require("../server");

function ticket(messages = []) {
  return {
    id: "ICT-P-MIRROR",
    createdAt: "2026-12-28T08:00:00.000Z",
    student: { fullName: "Mirror Student", email: "mirror@unn.edu.ng" },
    issue: { id: "email", label: "Email support" },
    description: "A sufficiently long problem description",
    status: "in-progress",
    messages
  };
}

async function waitForWrites(count) {
  for (let attempt = 0; attempt < 100 && saved.length < count; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(saved.length, count);
}

test("later website ticket writes preserve CMS drafts and merge message history", async () => {
  current = {
    id: "ICT-P-MIRROR",
    payload: {
      drafts: { visit: { message: "Draft survives", to: "mirror@unn.edu.ng" } },
      nextStep: { action: "visit", label: "Visit required" },
      nextStepAt: "2026-12-28T09:00:00.000Z",
      nextStepBy: "portal@example.test",
      messages: [{ at: "2026-12-28T09:00:00.000Z", from: "portal@example.test", text: "Staff reply" }]
    }
  };
  site.persistTicket(ticket());
  await waitForWrites(1);
  assert.equal(saved[0].payload.drafts.visit.message, "Draft survives");
  assert.equal(saved[0].payload.nextStep.action, "visit");
  assert.equal(saved[0].payload.nextStepAt, "2026-12-28T09:00:00.000Z");
  assert.equal(saved[0].payload.messages.length, 1);

  site.persistTicket(ticket([{ at: "2026-12-28T10:00:00.000Z", from: "website@example.test", text: "Website reply" }]));
  await waitForWrites(2);
  assert.equal(saved[1].payload.drafts.visit.message, "Draft survives");
  assert.equal(saved[1].payload.nextStep.action, "visit");
  assert.deepEqual(saved[1].payload.messages.map((message) => message.text), ["Staff reply", "Website reply"]);
});

test.after(() => {
  db.dbEnabled = original.dbEnabled;
  db.getRequest = original.getRequest;
  db.saveRequest = original.saveRequest;
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});
