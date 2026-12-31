"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const folder = fs.mkdtempSync(path.join(os.tmpdir(), "ict-owner-record-"));
const roster = path.join(folder, "roster.json");
const ownerFile = path.join(folder, "owner.json");
fs.writeFileSync(roster, JSON.stringify([{ registrationNumber: "2025/999999", fullName: "Synthetic Fixture", email: "fixture@students.invalid", synthetic: true }]));
fs.writeFileSync(ownerFile, JSON.stringify({ registrationNumber: "2024/123456", fullName: "Fixture Canonical", aliases: ["Fixture Alias"], email: "fixture@unn.edu.ng", department: "Library", faculty: "Education", level: "400" }));
const keys = ["DATA_DIR", "EMAIL_MODE", "STUDENT_RECORDS_FILE", "PORTAL_OWNER_RECORD_FILE", "SUPABASE_URL", "SUPABASE_SECRET_KEY", "SUPABASE_SERVICE_ROLE_KEY", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"];
const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
Object.assign(process.env, { DATA_DIR: folder, EMAIL_MODE: "file", STUDENT_RECORDS_FILE: roster, PORTAL_OWNER_RECORD_FILE: ownerFile, SUPABASE_URL: "", SUPABASE_SECRET_KEY: "", SUPABASE_SERVICE_ROLE_KEY: "", GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "" });
const site = require("../server");
let origin;

async function post(route, body) {
  return fetch(`${origin}${route}`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(body) });
}

test.before(async () => {
  await new Promise((resolve) => site.server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${site.server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => site.server.close(resolve));
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  fs.rmSync(folder, { recursive: true, force: true });
});

test("a private owner record is findable by its confirmed alias without a photo", async () => {
  const response = await post("/api/portal/lookup", { registrationNumber: "2024/123456", name: "Fixture Alias" });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.student.fullName, "Fixture Canonical");
  assert.equal(body.student.registrationNumber, "2024/123456");
  assert.equal(body.student.synthetic, false);
  assert.equal(body.student.photoEnrolled, false);
  assert.equal(body.student.aliases, undefined);
  assert.equal(body.student.email, "f***@unn.edu.ng");
  assert.equal(body.recordSource, "private owner record");
});

test("aliases are exact full names and do not authorize an unrelated person", async () => {
  assert.equal((await post("/api/portal/lookup", { registrationNumber: "2024/123456", name: "Alias Fixture" })).status, 200);
  assert.equal((await post("/api/portal/lookup", { registrationNumber: "2024/123456", name: "Unrelated Person" })).status, 409);
  assert.equal((await post("/api/portal/lookup", { registrationNumber: "2024/123456", name: "Fixture" })).status, 409);
});

test("lookup-only records cannot start face verification or expose the private file", async () => {
  const face = await post("/api/portal/face/challenge", { registrationNumber: "2024/123456", name: "Fixture Alias" });
  assert.equal(face.status, 409);
  assert.match((await face.json()).error, /no enrolled face photo/i);
  assert.equal((await fetch(`${origin}/data/portal/my-student.json`)).status, 404);
});
