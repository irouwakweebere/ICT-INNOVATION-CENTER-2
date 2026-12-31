"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { createPortalFace } = require("../portal-face");
const root = path.join(__dirname, "..");
const enrolled = {
  registrationNumber: "2025/999999", fullName: "Synthetic Fixture",
  email: "synthetic.fixture@unn.edu.ng", synthetic: false,
  photo: "test-roster/synthetic-face-test.jpg"
};
let input;
let result;
let lookupStudent = enrolled;
const face = createPortalFace({
  root, secret: () => "unit-test-secret", isProduction: () => false,
  googleConfigured: () => false, readGoogleEmail: () => "",
  emailAllowed: (email) => /^[^\s@]+@unn\.edu\.ng$/.test(email),
  findStudent: (registration, name) => registration === enrolled.registrationNumber && name === enrolled.fullName
    ? { status: "ok", student: lookupStudent } : { status: "not-found" },
  normalizeReg: (value) => value,
  guard: () => true,
  readBody: async () => input,
  reply: (_response, status, body, headers) => { result = { status, body, headers }; },
  studentEmail: (student) => student.email
});
const request = (cookie = "") => ({ method: "POST", headers: { cookie } });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function frameFor(step, index = 0) {
  const centerFrames = ["synthetic-face-test.jpg", "synthetic-front-2.jpg", "synthetic-front-3.jpg"];
  const file = step === "center" ? centerFrames[index] : `synthetic-turn-${step}.jpg`;
  return `data:image/jpeg;base64,${fs.readFileSync(path.join(__dirname, file)).toString("base64")}`;
}
async function begin() {
  input = { registrationNumber: enrolled.registrationNumber, name: enrolled.fullName };
  await face.start(request(), {});
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.steps, ["center", "center", "center"]);
  return { challenge: result.body, cookie: result.headers["Set-Cookie"].split(";")[0] };
}

test("synthetic and non-university records are never eligible", () => {
  assert.equal(face.eligibleEmail({ ...enrolled, synthetic: true }), "");
  assert.equal(face.eligibleEmail({ ...enrolled, email: "test@students.invalid" }), "");
});
test("synthetic records are rejected before a camera challenge is issued", async () => {
  lookupStudent = { ...enrolled, synthetic: true };
  try {
    input = { registrationNumber: enrolled.registrationNumber, name: enrolled.fullName };
    await face.start(request(), {});
    assert.equal(result.status, 403);
    assert.equal(result.body.code, "TEST_RECORD");
  } finally {
    lookupStudent = enrolled;
  }
});
test("malformed and multibyte face signatures are rejected safely", async () => {
  const forged = `live3|${enrolled.registrationNumber}|${enrolled.email}|${Date.now() + 60_000}|nonce|${"é".repeat(64)}`;
  assert.equal(face.verified(request(`ict_portal_face=${encodeURIComponent(forged)}`), enrolled), false);
  assert.equal(face.verified(request("ict_portal_face=%E0%A4%A"), enrolled), false);
  const { challenge } = await begin();
  input = { challengeId: challenge.challengeId, index: 0, frame: frameFor("center") };
  await face.frame(request(`ict_portal_challenge=${encodeURIComponent(`${challenge.challengeId}|nonce|${"é".repeat(64)}`)}`), {});
  assert.equal(result.status, 403);
});

test("no photo-upload or old one-frame proof is accepted", () => {
  assert.equal(face.verified({ headers: { cookie: "ict_portal_face=2025%2F999999%7Ctest%7C1%7Cnonce%7Csignature" } }, enrolled), false);
  const oldPayload = ["live2", enrolled.registrationNumber, enrolled.email, Date.now() + 60_000, "old-nonce"].join("|");
  const oldSignature = crypto.createHmac("sha256", "unit-test-secret").update(oldPayload).digest("hex");
  const oldCookie = `ict_portal_face=${encodeURIComponent(`${oldPayload}|${oldSignature}`)}`;
  assert.equal(face.verified(request(oldCookie), enrolled), false);
});
test("server-issued front-only challenge grants proof only after all three frames", async () => {
  const { challenge, cookie } = await begin();
  input = { challengeId: challenge.challengeId, index: 0, frame: frameFor("center") };
  await face.frame(request(), {});
  assert.equal(result.status, 403, "frame without matching challenge cookie");
  for (let index = 0; index < 3; index += 1) {
    await sleep(900);
    input = { challengeId: challenge.challengeId, index, frame: frameFor(challenge.steps[index], index) };
    await face.frame(request(cookie), {});
    assert.equal(result.status, 200, JSON.stringify(result.body));
  }
  assert.equal(result.body.verified, true);
  const proof = result.headers["Set-Cookie"].split(";")[0];
  assert.equal(face.verified({ headers: { cookie: proof } }, enrolled), true);
  assert.equal(face.verified({ headers: { cookie: proof } }, { ...enrolled, registrationNumber: "2025/999998" }), false);
  assert.equal(face.verified({ headers: { cookie: proof } }, { ...enrolled, synthetic: true }), false);
  await face.frame(request(cookie), {});
  assert.equal(result.status, 410, "one-time challenge cannot be replayed");
});
test("live YuNet landmark yaw feedback requires the issued camera session", async () => {
  const { challenge, cookie } = await begin();
  for (const [step, expected] of [["center", 0], ["left", -1], ["right", 1]]) {
    input = { challengeId: challenge.challengeId, frame: frameFor(step) };
    await face.pose(request(), {});
    assert.equal(result.status, 403, "no yaw result without camera session cookie");
    await face.pose(request(cookie), {});
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.found, true);
    if (step === "center") assert.ok(Math.abs(result.body.yaw) < 0.14);
    else assert.equal(Math.sign(result.body.yaw), expected);
  }
});
test("reusing a single photo for multiple camera steps is refused", async () => {
  const { challenge, cookie } = await begin();
  await sleep(900);
  input = { challengeId: challenge.challengeId, index: 0, frame: frameFor("center") };
  await face.frame(request(cookie), {});
  assert.equal(result.status, 200);
  await sleep(900);
  input = { challengeId: challenge.challengeId, index: 1, frame: frameFor("center") };
  await face.frame(request(cookie), {});
  assert.equal(result.status, 400);
  assert.match(result.body.error, /new camera frame/i);
});
test("server-side face comparison rejects a different face in the front-only challenge", () => {
  const body = {
    recordPhoto: path.join(__dirname, "synthetic-face-test.jpg"),
    steps: ["center", "center", "center"],
    frames: ["synthetic-face-negative.jpg", "synthetic-front-2.jpg", "synthetic-front-3.jpg"]
      .map((file) => fs.readFileSync(path.join(__dirname, file)).toString("base64"))
  };
  const verdict = JSON.parse(execFileSync(process.env.PORTAL_FACE_PYTHON || "python3", [path.join(root, "verify-liveness.py")], {
    input: JSON.stringify(body), encoding: "utf8", timeout: 15_000
  }));
  assert.equal(verdict.match, false);
  assert.match(verdict.reason, /did not match/i);
});
test("side-facing frames cannot complete the front-only challenge", () => {
  const body = {
    recordPhoto: path.join(__dirname, "synthetic-face-test.jpg"),
    steps: ["center", "center", "center"],
    frames: ["synthetic-face-test.jpg", "synthetic-turn-left.jpg", "synthetic-turn-right.jpg"]
      .map((file) => fs.readFileSync(path.join(__dirname, file)).toString("base64"))
  };
  const verdict = JSON.parse(execFileSync(process.env.PORTAL_FACE_PYTHON || "python3", [path.join(root, "verify-liveness.py")], {
    input: JSON.stringify(body), encoding: "utf8", timeout: 15_000
  }));
  assert.equal(verdict.match, false);
  assert.match(verdict.reason, /straight toward the camera/i);
});
