"use strict";
/* Server-issued front-view camera challenge. No photo uploads or stored selfies. */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { get } = require("@vercel/blob");

function createPortalFace({ root, secret, isProduction, googleConfigured, readGoogleEmail, emailAllowed, findStudent, normalizeReg, guard, readBody, reply, studentEmail }) {
  const proofName = "ict_portal_face";
  const challengeName = "ict_portal_challenge";
  const proofDuration = 5 * 60 * 1000;
  const challengeDuration = 2 * 60 * 1000;
  const challenges = new Map();
  const sign = (value) => crypto.createHmac("sha256", secret()).update(value).digest("hex");
  function signatureMatches(actual, expected) {
    if (typeof actual !== "string") return false;
    const a = Buffer.from(actual, "utf8");
    const b = Buffer.from(expected, "utf8");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  const cookie = (name, value, maxAge) => `${name}=${encodeURIComponent(value)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${isProduction() ? "; Secure" : ""}`;
  function cookieValue(request, name) {
    const match = String(request.headers.cookie || "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
    if (!match) return "";
    try { return decodeURIComponent(match[1]); } catch { return ""; }
  }
  function eligibleEmail(student) {
    const email = studentEmail(student);
    return student && !student.synthetic && emailAllowed(email) ? email : "";
  }
  function proof(request) {
    const parts = cookieValue(request, proofName).split("|");
    // A changed verification method invalidates all previously issued proofs.
    if (parts.length !== 6 || parts[0] !== "live3") return null;
    const [version, registration, email, expiry, nonce, signature] = parts;
    const expected = sign([version, registration, email, expiry, nonce].join("|"));
    if (!signatureMatches(signature, expected) || !Number.isFinite(Number(expiry)) || Number(expiry) < Date.now()) return null;
    return { registration, email };
  }
  function registration(request) {
    return proof(request)?.registration || "";
  }
  function verified(request, student) {
    const current = proof(request);
    if (!current || !student) return false;
    if (current.registration !== normalizeReg(student.registrationNumber) || current.email !== eligibleEmail(student)) return false;
    return !googleConfigured() || readGoogleEmail(request) === current.email;
  }
  async function ensureOwnerPhoto(photoPath) {
    if (fs.existsSync(photoPath)) return photoPath;
    const blobPath = String(process.env.PORTAL_OWNER_PHOTO_BLOB_PATH || "").trim();
    if (!blobPath) return "";
    const result = await get(blobPath, { access: "private" });
    if (!result || result.statusCode !== 200) return "";
    fs.mkdirSync(path.dirname(photoPath), { recursive: true });
    const chunks = [];
    for await (const chunk of result.stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    fs.writeFileSync(photoPath, Buffer.concat(chunks), { mode: 0o600 });
    return photoPath;
  }
  async function runFaceService(payload) {
    const base = String(process.env.FACE_SERVICE_URL || "").trim().replace(/\/+$/, "");
    if (!base) return null;
    const requestPayload = { ...payload };
    if (payload.recordPhoto) {
      const photo = path.resolve(payload.recordPhoto);
      requestPayload.recordPhoto = "";
      requestPayload.recordPhotoBase64 = fs.readFileSync(photo).toString("base64");
    }
    const response = await fetch(`${base}/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(requestPayload),
      signal: AbortSignal.timeout(20_000)
    });
    if (!response.ok) throw new Error(`Face service returned HTTP ${response.status}`);
    return response.json();
  }
  async function checkIdentity(request, response, body) {
    const found = findStudent(body.registrationNumber, body.name);
    if (found.status !== "ok") { reply(response, 403, { error: "That name and registration number could not be verified." }); return null; }
    const student = found.student;
    if (student.synthetic) {
      reply(response, 403, { code: "TEST_RECORD", error: "This is a synthetic sample record, not the UNN register. A verified student record is required." });
      return null;
    }
    const email = eligibleEmail(student);
    if (!email) { reply(response, 403, { code: "REGISTER_FIRST", error: "This record needs a verified @unn.edu.ng address. If you do not have one, apply through the Website Unit before submitting a complaint." }); return null; }
    if (googleConfigured() && readGoogleEmail(request) !== email) {
      reply(response, 403, { error: "Sign in with the @unn.edu.ng Google account on this record before the camera check." }); return null;
    }
    const photo = path.resolve(root, student.photo || "");
    let enrolledPhoto = "";
    try { enrolledPhoto = await ensureOwnerPhoto(photo); }
    catch (error) { console.error("[portal] Could not load enrolled photo:", error.message); }
    if (!student.photo || !enrolledPhoto || !fs.existsSync(enrolledPhoto) || !fs.statSync(enrolledPhoto).isFile()) {
      reply(response, 409, { error: "There is no enrolled face photo on this record yet." }); return null;
    }
    return { student, email, photo: enrolledPhoto };
  }
  function prune() {
    for (const [id, item] of challenges) {
      if (item.expiresAt < Date.now()) { item.frames.length = 0; challenges.delete(id); }
    }
    if (challenges.size >= 40) {
      const oldest = challenges.keys().next().value;
      challenges.get(oldest).frames.length = 0;
      challenges.delete(oldest);
    }
  }
  function runDetector(payload) {
    if (String(process.env.FACE_SERVICE_URL || "").trim()) {
      return runFaceService(payload).then((result) => result || { match: false, reason: "Camera checking is unavailable. Try again later." })
        .catch((error) => ({ match: false, reason: error.message || "Camera checking is unavailable. Try again later." }));
    }
    return new Promise((resolve) => {
      const child = spawn(process.env.PORTAL_FACE_PYTHON || "python3", [path.join(root, "verify-liveness.py")], { cwd: root, stdio: ["pipe", "pipe", "pipe"] });
      let output = "";
      let done = false;
      const finish = (result) => { if (!done) { done = true; resolve(result); } };
      const timeout = setTimeout(() => { child.kill(); finish({ match: false, reason: "Camera check timed out. Try again." }); }, 15_000);
      child.stdout.on("data", (chunk) => { output += chunk.toString().slice(0, 2000); });
      child.on("error", () => { clearTimeout(timeout); finish({ match: false, reason: "Camera checking is unavailable. Try again later." }); });
      child.on("close", () => {
        clearTimeout(timeout);
        try { finish(JSON.parse(output)); }
        catch { finish({ match: false, reason: "Camera checking is unavailable. Try again later." }); }
      });
      child.stdin.on("error", () => {});
      child.stdin.end(JSON.stringify(payload));
    });
  }
  async function start(request, response) {
    if (request.method !== "POST") return reply(response, 405, { error: "Method not allowed." });
    if (!guard(request, response, "face-start")) return;
    let body;
    try { body = await readBody(request, 8192); }
    catch (error) { return reply(response, error.status || 400, { error: error.message }); }
    const identity = await checkIdentity(request, response, body);
    if (!identity) return;
    prune();
    const id = crypto.randomBytes(24).toString("hex");
    const browserNonce = crypto.randomBytes(16).toString("hex");
    const steps = ["center", "center", "center"];
    const entry = { registration: normalizeReg(identity.student.registrationNumber), email: identity.email,
      photo: identity.photo, steps, frames: [], browserNonce, lastAt: Date.now(), expiresAt: Date.now() + challengeDuration };
    challenges.set(id, entry);
    // Drop unfinished camera frames even when the student closes the tab and
    // there is no later request to trigger pruning.
    setTimeout(() => {
      if (challenges.get(id) === entry) { entry.frames.length = 0; challenges.delete(id); }
    }, challengeDuration + 1000).unref();
    const token = `${id}|${browserNonce}`;
    reply(response, 200, { challengeId: id, steps, expiresInSeconds: 120 }, {
      "Set-Cookie": cookie(challengeName, `${token}|${sign(token)}`, 120)
    });
  }
  // YuNet's five face landmarks keep all three captures front-facing.
  async function pose(request, response) {
    if (request.method !== "POST") return reply(response, 405, { error: "Method not allowed." });
    if (!guard(request, response, "face-pose")) return;
    let body;
    try { body = await readBody(request, 900_000); }
    catch (error) { return reply(response, error.status || 400, { error: error.message }); }
    const id = String(body.challengeId || "");
    const entry = challenges.get(id);
    if (!entry || entry.expiresAt < Date.now()) return reply(response, 410, { error: "Camera challenge expired. Start again." });
    const token = cookieValue(request, challengeName).split("|");
    const expected = sign(`${id}|${entry.browserNonce}`);
    if (token.length !== 3 || token[0] !== id || token[1] !== entry.browserNonce || !signatureMatches(token[2], expected)) {
      return reply(response, 403, { error: "Camera challenge belongs to a different session. Start again." });
    }
    if (googleConfigured() && readGoogleEmail(request) !== entry.email) return reply(response, 403, { error: "Sign in with the matching university account." });
    const match = String(body.frame || "").match(/^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/i);
    if (!match || match[1].length > 870_000) return reply(response, 400, { error: "Use the live camera for this check." });
    const verdict = await runDetector({ mode: "pose", frame: match[1] });
    if (typeof verdict.yaw !== "number") return reply(response, 200, { found: false, message: verdict.reason || "Place one clear face inside the outline." });
    reply(response, 200, { found: true, yaw: verdict.yaw });
  }
  async function frame(request, response) {
    if (request.method !== "POST") return reply(response, 405, { error: "Method not allowed." });
    if (!guard(request, response, "face-frame")) return;
    let body;
    try { body = await readBody(request, 900_000); }
    catch (error) { return reply(response, error.status || 400, { error: error.message }); }
    const id = String(body.challengeId || "");
    const entry = challenges.get(id);
    if (!entry || entry.expiresAt < Date.now()) {
      if (entry) entry.frames.length = 0;
      challenges.delete(id);
      return reply(response, 410, { error: "Camera challenge expired. Start again." });
    }
    const token = cookieValue(request, challengeName).split("|");
    const expected = sign(`${id}|${entry.browserNonce}`);
    if (token.length !== 3 || token[0] !== id || token[1] !== entry.browserNonce || !signatureMatches(token[2], expected)) {
      return reply(response, 403, { error: "Camera challenge belongs to a different session. Start again." });
    }
    if (googleConfigured() && readGoogleEmail(request) !== entry.email) return reply(response, 403, { error: "Sign in with the matching university account." });
    const index = entry.frames.length;
    if (body.index !== index || index >= 3) return reply(response, 409, { error: "Camera steps must be completed in order. Start again." });
    const now = Date.now();
    if (now - entry.lastAt < 850) return reply(response, 429, { error: "Hold each position for a moment before capturing." });
    const match = String(body.frame || "").match(/^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/i);
    if (!match || match[1].length > 870_000) return reply(response, 400, { error: "Use the live camera to capture each step." });
    const digest = crypto.createHash("sha256").update(match[1]).digest("hex");
    if (entry.hashes && entry.hashes.includes(digest)) return reply(response, 400, { error: "Each step needs a new camera frame." });
    (entry.hashes ||= []).push(digest);
    entry.frames.push(match[1]);
    entry.lastAt = now;
    if (entry.frames.length < 3) return reply(response, 200, { received: true, next: entry.steps[entry.frames.length] });
    challenges.delete(id); // one-time, even if comparison fails
    const verdict = await runDetector({ recordPhoto: entry.photo, frames: entry.frames, steps: entry.steps });
    entry.frames.length = 0;
    if (!verdict.match) return reply(response, 403, { error: verdict.reason || "Camera challenge failed. Try again." });
    const expiry = Date.now() + proofDuration;
    const nonce = crypto.randomBytes(16).toString("hex");
    const payload = ["live3", entry.registration, entry.email, expiry, nonce].join("|");
    reply(response, 200, { verified: true, expiresInSeconds: 300 }, {
      "Set-Cookie": cookie(proofName, `${payload}|${sign(payload)}`, 300)
    });
  }
  return { start, frame, pose, verified, eligibleEmail, registration };
}
module.exports = { createPortalFace };
