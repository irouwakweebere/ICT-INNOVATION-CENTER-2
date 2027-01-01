"use strict";

/**
 * ICT Innovation Center — University of Nigeria, Nsukka
 * Website server: static files + request-intake API.
 *
 * Run with:  node server.js
 * Requires:  Node.js 18.17 or later (uses the built-in fetch API).
 *
 * No third-party dependencies. The file is organised in eight sections:
 *
 *   1. Configuration            — .env loading and settings
 *   2. HTTP helpers             — JSON responses, body reading, security
 *   3. Validation               — request schemas (single source of truth)
 *   4. Messages                 — email subject and body builders
 *   5. Delivery                 — Resend email, or the local JSONL store
 *   6. Rate limiting            — per-IP protection for the public forms
 *   7. Portal service desk       — student lookup, tickets, staff
 *   8. Static files             — allow-list serving of the website
 *   9. Router and startup       — request handling, logging, shutdown
 */

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const nodeCrypto = require("node:crypto");
const { createPortalFace } = require("./portal-face");
const { PORTAL_ISSUES } = require("./portal-issue-config");

// The public site only needs the database layer. The CMS is a separate
// application in ict-cms/ with its own server; it is not part of this one.
// The two share the database and nothing else.
const db = require("./db");

/* ==========================================================================
   1. Configuration
   ========================================================================== */

const ROOT = __dirname;

/**
 * Read `.env` (if present) without overwriting variables already set in the
 * environment. Supports `KEY=value`, an optional `export` prefix, quoted
 * values, and comment lines. Deliberately dependency free.
 */
function loadEnvironment() {
  const envPath = path.join(ROOT, ".env");
  let contents;
  try {
    contents = fs.readFileSync(envPath, "utf8");
  } catch {
    return;
  }

  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match || (process.env[match[1]] !== undefined && String(process.env[match[1]]).trim() !== "")) continue;

    let value = match[2].trim();
    const quoted =
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"));
    if (quoted) value = value.slice(1, -1);

    process.env[match[1]] = value;
  }
}

loadEnvironment();

const EMAIL_MODES = new Set(["auto", "emailjs", "resend", "smtp", "file"]);

const config = {
  root: ROOT,
  port: Number.parseInt(process.env.PORT, 10) > 0 ? Number.parseInt(process.env.PORT, 10) : 3000,
  host: process.env.HOST || "0.0.0.0",
  nodeEnv: (process.env.NODE_ENV || "development").toLowerCase(),
  get isProduction() {
    return this.nodeEnv === "production";
  },
  emailMode: EMAIL_MODES.has((process.env.EMAIL_MODE || "auto").toLowerCase())
    ? (process.env.EMAIL_MODE || "auto").toLowerCase()
    : "auto",
  // Who the Centre's mail appears to come from. EmailJS sends through the
  // service connected in its dashboard, so this is the display name/address the
  // template prints — set it to the mailbox the Centre actually monitors
  // (ictzoom@unn.edu.ng) rather than letting a template hard-code a Zoom login.
  mailFromName: (process.env.MAIL_FROM_NAME || "ICT Innovation Center").trim(),
  mailFromEmail: (process.env.MAIL_FROM_EMAIL || "").trim(),
  // Every address the client-facing mail is allowed to reach. Empty means no
  // restriction. This exists because EmailJS's free plan only delivers to the
  // address verified in its dashboard: without it, a message to a student is
  // accepted by EmailJS and then silently dropped, and the officer is told the
  // client was emailed when nobody was.
  mailRecipientAllowlist: (process.env.MAIL_RECIPIENT_ALLOWLIST || "")
    .split(/[\s,]+/)
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean),
  // "test" sends every message to MAIL_TEST_RECIPIENT instead of the real
  // client, so the wording can be checked without spending EmailJS quota on
  // strangers. The real destination is still printed on the message and logged.
  mailTestMode: (process.env.MAIL_TEST_MODE || "").trim().toLowerCase() === "test",
  mailTestRecipient: (process.env.MAIL_TEST_RECIPIENT || "").trim(),
  resendApiKey: (process.env.RESEND_API_KEY || "").trim(),
  resendFromEmail: (process.env.RESEND_FROM_EMAIL || "").trim(),
  resendApiUrl: (process.env.RESEND_API_URL || "https://api.resend.com").replace(/\/+$/, "") + "/emails",
  // EmailJS: a service + template + key pair. The template must use the
  // variables this server fills in (see emailJsMessage below), so the wording
  // of the email is edited in the EmailJS dashboard, not in this file.
  emailjsServiceId: (process.env.EMAILJS_SERVICE_ID || "").trim(),
  emailjsTemplateId: (process.env.EMAILJS_TEMPLATE_ID || "").trim(),
  emailjsPublicKey: (process.env.EMAILJS_PUBLIC_KEY || "").trim(),
  emailjsPrivateKey: (process.env.EMAILJS_PRIVATE_KEY || "").trim(),
  emailjsApiUrl: (process.env.EMAILJS_API_URL || "https://api.emailjs.com/api/v1.0").replace(/\/+$/, ""),
  // SMTP: mail sent from the Center's own mailbox. This is the only channel
  // that reaches an arbitrary client address without an eligible delivery plan or a verified
  // domain, because the Centre's Google account is the sender.
  smtpHost: (process.env.SMTP_HOST || "").trim(),
  smtpPort: Number.parseInt(process.env.SMTP_PORT, 10) > 0 ? Number.parseInt(process.env.SMTP_PORT, 10) : 465,
  smtpUser: (process.env.SMTP_USER || "").trim(),
  smtpPass: (process.env.SMTP_PASS || "").trim(),
  smtpFromEmail: (process.env.SMTP_FROM_EMAIL || process.env.SMTP_USER || "").trim(),
  smtpFromName: (process.env.SMTP_FROM_NAME || process.env.MAIL_FROM_NAME || "ICT Innovation Center").trim(),
  innovationEmail: (process.env.INNOVATION_EMAIL || "ict@unn.edu.ng").trim(),
  allowedOrigins: (process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean),
  // Where the CMS lives, for the footer's "CMS" link. It is an environment
  // value because the CMS is a separate deployment: a hard-coded
  // http://localhost:4000 meant the link was wrong for everyone except the
  // person who wrote it. Empty hides the link.
  cmsUrl: (process.env.CMS_URL || process.env.CMS_PUBLIC_URL || "").trim().replace(/\/+$/, ""),
  dataDir: process.env.DATA_DIR
    ? path.resolve(process.env.DATA_DIR)
    : process.env.VERCEL
      ? path.join("/tmp", "ict-data")
      : path.join(ROOT, "data"),
  maxBodyBytes: 64 * 1024,
  maxUploadBytes: 4 * 1024 * 1024,
  // Per-desk submission budget, passed to guardSubmit as a bucket. Twelve in
  // ten minutes per desk per address: busy enough for a whole laboratory
  // arriving at once, tight enough that one address cannot flood every queue.
  rateLimit: { windowMs: 10 * 60 * 1000, max: 12 },
  lookupRateLimit: { windowMs: 10 * 60 * 1000, max: 25 },

  // --- Portal service desk ------------------------------------------------
  // Access code for the staff dashboard (?page=staff). When it is not set a
  // random code is generated at startup and printed to the console.
  staffAccessCode: (process.env.STAFF_ACCESS_CODE || "").trim(),
  // The Innovation Unit runs its own desk with its own access code.
  innovationAccessCode: (process.env.INNOVATION_ACCESS_CODE || "").trim(),
  // The Zoom account the Innovation Unit books meeting rooms on.
  zoomAccount: (process.env.ZOOM_ACCOUNT || "ict.zoom1@unn.edu.ng").trim(),
  // Optional join link template. {room} is replaced with the room name.
  zoomLinkTemplate: (process.env.ZOOM_LINK || "").trim(),
  // Zoom Server-to-Server OAuth credentials. When all three are present the
  // server creates a real scheduled meeting on `zoomAccount` after an officer
  // confirms a booking; when they are absent the dashboard records the booking
  // and says plainly that Zoom was not created, rather than pretending.
  zoomAccountId: (process.env.ZOOM_ACCOUNT_ID || "").trim(),
  zoomClientId: (process.env.ZOOM_CLIENT_ID || "").trim(),
  zoomClientSecret: (process.env.ZOOM_CLIENT_SECRET || "").trim(),
  // How long the reservation runs. Matches the four-hour meeting block.
  zoomMeetingDurationMinutes: Number(process.env.ZOOM_DURATION_MINUTES || 240) || 240,
  // The Innovation officer works in the CMS, which is a separate application
  // talking to the same database. Accepting a booking has to happen here, on
  // the site that owns the Zoom call and the inbox, so the CMS proves who it
  // is with this shared secret. Both .env files must agree; when it is empty
  // the bridge is closed and the CMS cannot accept bookings — it says so
  // rather than showing a button that cannot work.
  bridgeToken: (process.env.INTERNAL_BRIDGE_TOKEN || "").trim(),
  // Every unit desk needs a code. They come from UNIT_ACCESS_CODES as
  // "website=111111,webometrics=222222"; any unit left out gets a random code
  // printed at startup so nobody is locked out.
  unitAccessCodes: (process.env.UNIT_ACCESS_CODES || "").trim(),
  // Student records: a JSON file exported from the university, or the sample
  // dataset built into this file. See loadStudentRecords().
  studentRecordsFile: (process.env.STUDENT_RECORDS_FILE || path.join(ROOT, "test-roster/students.json")).trim(),
  // Optional private record, kept outside the committed synthetic roster.
  // An explicitly empty value disables auto-discovery for tests/deployments.
  portalOwnerRecordFile: process.env.PORTAL_OWNER_RECORD_FILE === undefined && fs.existsSync(path.join(ROOT, "data/portal/my-student.json"))
    ? path.join(ROOT, "data/portal/my-student.json")
    : (process.env.PORTAL_OWNER_RECORD_FILE || "").trim(),

  // Google sign-in for the portal. The university's mail runs on Google
  // Workspace (unn.edu.ng's MX records are Google's), so a Google account can
  // say who a student is without them typing an address.
  //
  // Optional: with no credentials the portal simply keeps asking for the
  // registration number and name, exactly as before. Nothing breaks.
  googleClientId: (process.env.GOOGLE_CLIENT_ID || "").trim(),
  googleClientSecret: (process.env.GOOGLE_CLIENT_SECRET || "").trim(),
  // The only addresses allowed to sign in. A Google account outside this
  // domain is refused: a personal Gmail says nothing about who the person is.
  googleAllowedDomain: "unn.edu.ng",
  // Where Google sends the browser back. Must match the redirect URI registered
  // in the Google Cloud console, character for character.
  googleRedirectUri: (process.env.GOOGLE_REDIRECT_URI || "").trim(),

  // Canonical public origin used when constructing request URLs.
  publicSiteUrl: (process.env.PUBLIC_SITE_URL || "").trim().replace(/\/+$/, "")
};

/* ==========================================================================
   2. HTTP helpers
   ========================================================================== */

/*
 * The page is routinely shown inside a hosting preview pane (an iframe on a
 * different origin), so it must be frameable. `ALLOW_IFRAME=0` restores the
 * old clickjacking-hardened behaviour for a standalone deployment, and even
 * when framing is allowed the app is never framed by an arbitrary site:
 * `frame-ancestors` lists the preview host family explicitly.
 */
const FRAME_ANCESTORS = (process.env.FRAME_ANCESTORS || "https: http:")
  .split(/[\s,]+/)
  .map((value) => value.trim())
  .filter(Boolean);

const allowFraming = process.env.ALLOW_IFRAME !== "0";

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  // `origin-when-cross-origin` matters for the footer's CMS link. Under
  // `strict-origin-when-cross-origin` the browser sends no referrer at all to an
  // http:// destination reached from an https:// page, so when somebody clicked
  // "CMS" on a plain-HTTP deployment the CMS saw no Origin/Referer and refused
  // the sign-in as cross-site. This keeps the path private across origins while
  // still naming the origin, which is exactly what the CMS needs to trust it.
  "Referrer-Policy": "origin-when-cross-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  // The student portal's active motion check needs the camera on this origin;
  // microphone and location remain unavailable. Embedded previews also need
  // their parent iframe to grant camera permission, so direct HTTPS is safest.
  "Permissions-Policy": "camera=(self), microphone=(), geolocation=()",
  ...(allowFraming ? {} : { "X-Frame-Options": "DENY" })
};

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data:",
  "connect-src 'self'",
  "form-action 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  `frame-ancestors ${allowFraming ? FRAME_ANCESTORS.join(" ") : "'none'"}`
].join("; ");

function sendJson(response, status, body, extraHeaders = {}) {
  if (response.writableEnded || response.destroyed) return;
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
    ...SECURITY_HEADERS,
    ...extraHeaders
  });
  response.end(payload);
}

function sendHtml(response, status, html, extraHeaders = {}) {
  if (response.writableEnded || response.destroyed) return;
  response.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(html),
    "Cache-Control": "no-store",
    "Content-Security-Policy": CONTENT_SECURITY_POLICY,
    ...SECURITY_HEADERS,
    ...extraHeaders
  });
  response.end(html);
}

/**
 * Read and parse a JSON request body with a hard size limit.
 * Rejects with an error carrying `status` so the router can answer correctly.
 */
function readJsonBody(request, limit = config.maxBodyBytes) {
  return new Promise((resolve, reject) => {
    if (request.body !== undefined) {
      const parsed = typeof request.body === "string"
        ? (() => {
            try { return JSON.parse(request.body); }
            catch { return null; }
          })()
        : request.body;
      if (isPlainObject(parsed)) {
        resolve(parsed);
        return;
      }
      reject(Object.assign(new Error("Please submit a valid request."), { status: 400 }));
      return;
    }
    const chunks = [];
    let size = 0;
    let settled = false;

    const fail = (status, message) => {
      if (settled) return;
      settled = true;
      const error = new Error(message);
      error.status = status;
      reject(error);
    };

    request.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        request.resume();
        fail(413, "This request is too large. Please shorten your message and try again.");
        return;
      }

      chunks.push(chunk);
    });

    request.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch {
          // Some Vercel service adapters expose JSON request bodies with every
          // quote removed. Recover the common object shape used by public forms.
          const restored = raw
            .replace(/([{,]\s*)([A-Za-z_$][A-Za-z0-9_$]*)(\s*:)/g, '$1"$2"$3')
            .replace(/(:\s*)([^,\[\]{}]+)(?=\s*[,}\]])/g, (match, prefix, value) => {
              const trimmed = value.trim();
              if (/^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?)$/i.test(trimmed)) return `${prefix}${trimmed}`;
              return `${prefix}${JSON.stringify(trimmed)}`;
            });
          parsed = JSON.parse(restored);
        }
        if (!isPlainObject(parsed)) {
          reject(Object.assign(new Error("Please submit a valid request object."), { status: 400 }));
          return;
        }
        resolve(parsed);
      } catch {
        const error = new Error("Please submit a valid request.");
        error.status = 400;
        reject(error);
      }
    });

    request.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

function readRawBody(request, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    request.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        request.resume();
        reject(Object.assign(new Error("Request body is too large."), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    request.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

/**
 * Decode a URL pathname without throwing on malformed percent-encoding.
 * Returns `null` when the path cannot be decoded, so the router answers 400
 * instead of letting a `URIError` take the whole process down.
 */
function safeDecodePathname(url) {
  let pathname;
  try {
    pathname = new URL(url, "http://localhost").pathname;
  } catch {
    return null;
  }
  try {
    return decodeURIComponent(pathname);
  } catch {
    return null;
  }
}

function requestHostname(request) {
  const candidates = [request.headers["x-forwarded-host"], request.headers.host];
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || !candidate) continue;
    const first = candidate.split(",")[0].trim();
    try {
      return new URL(`http://${first}`).host.toLowerCase();
    } catch {
      /* keep looking */
    }
  }
  return "";
}

function parseOrigin(origin) {
  try {
    const parsed = new URL(origin);
    return { host: parsed.host.toLowerCase(), protocol: parsed.protocol, hostname: parsed.hostname.toLowerCase() };
  } catch {
    return null;
  }
}

/**
 * Defence in depth for the JSON endpoints. The API is cookie-free, so this is
 * an anti-abuse measure rather than a CSRF boundary: cross-site form posts and
 * scripted spam are rejected, while requests from the same origin (including
 * behind a reverse proxy that reports `x-forwarded-host`) are accepted.
 */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1", "0.0.0.0"]);

/**
 * In development the site is often opened from a different local port — VS
 * Code Live Server (5500), `python -m http.server` (8000) or straight from
 * disk (`file://`, which sends `Origin: null`). Those pages are still ours, so
 * while NODE_ENV is not production they may call the API. Production keeps the
 * strict same-origin rule.
 */
function isDevelopmentOrigin(origin) {
  if (config.isProduction) return false;
  if (origin === "null") return true; // file://
  const parsed = parseOrigin(origin);
  return Boolean(parsed && LOOPBACK_HOSTS.has(parsed.hostname));
}

function isAllowedOrigin(request, allowedOrigins = config.allowedOrigins) {
  const origin = request.headers.origin;
  if (!origin) return true; // Non-browser client (curl, monitoring, server-to-server).
  if (isDevelopmentOrigin(origin)) return true;

  const parsed = parseOrigin(origin);
  if (!parsed) return false;

  const hostHeader = requestHostname(request);
  if (!hostHeader) return false;

  if (parsed.host === hostHeader) return true;

  for (const allowed of allowedOrigins) {
    const allowedOrigin = parseOrigin(allowed);
    if (allowedOrigin && allowedOrigin.host === parsed.host) return true;
  }

  // Tolerate proxies that switch http/https or add a default port.
  return parsed.hostname === hostHeader.split(":")[0] && (parsed.protocol === "http:" || parsed.protocol === "https:");
}

function clientIp(request) {
  const forwarded = request.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded) return forwarded.split(",")[0].trim();
  return (request.socket && request.socket.remoteAddress) || "unknown";
}

/* ==========================================================================
   3. Validation
   --------------------------------------------------------------------------
   The option lists below are the single source of truth for the dropdowns in
   `index.html`. If they drift apart, requests fail with confusing errors —
   that is exactly the bug that used to break every student-portal submission,
   so the lists live here and are copied verbatim into the form markup.
   ========================================================================== */

const GENDER_OPTIONS = ["Female", "Male", "Prefer not to say"];

const WEBSITE_TYPES = [
  "Business or organization",
  "Personal portfolio",
  "Online store",
  "School or educational",
  "Other"
];

const DEVICE_TYPES = [
  "Laptop",
  "Desktop computer",
  "Printer",
  "Other computer appliance"
];

const PORTAL_ISSUE_TYPES = [
  "Cannot log in or access my account",
  "Student profile",
  "Change of email",
  "Upgrade of level",
  "Adding of course",
  "Dropping of course",
  "Extra unit (Final Year)",
  "Late course registration"
];

const SERVICE_SCHEMAS = {
  contact: {
    required: ["name", "gender", "email", "department", "description"],
    fields: { name: 120, gender: 40, email: 120, department: 120, description: 3000 },
    options: {}
  },
  software: {
    required: [
      "name", "gender", "phone", "email", "department",
      "websiteType", "timeline", "features", "description"
    ],
    fields: {
      name: 120, gender: 40, phone: 30, email: 120, department: 120, websiteType: 80,
      timeline: 120, features: 3000, description: 3000, domainHosting: 1000
    },
    options: { websiteType: WEBSITE_TYPES }
  },
  hardware: {
    required: ["name", "gender", "phone", "email", "deviceType", "makeModel", "issue"],
    fields: {
      name: 120, gender: 40, phone: 30, email: 120, department: 120, deviceType: 80,
      makeModel: 160, issue: 3000, details: 1500
    },
    options: { deviceType: DEVICE_TYPES }
  },
  portal: {
    required: [
      "name", "gender", "email", "phone", "registrationNumber",
      "department", "issueType", "description"
    ],
    fields: {
      name: 120, gender: 40, email: 120, phone: 30, registrationNumber: 40,
      department: 120, issueType: 80, description: 3000
    },
    options: { issueType: PORTAL_ISSUE_TYPES }
  },
  training: {
    required: ["name", "gender", "email", "guardianName", "guardianPhone", "course"],
    fields: {
      name: 120, gender: 40, email: 120, phone: 30,
      guardianName: 120, guardianPhone: 30, course: 20
    },
    options: { course: ["basic", "coding"] }
  }
};

const OPTION_LABELS = {
  websiteType: "website type",
  deviceType: "device type",
  issueType: "portal issue",
  course: "course"
};

const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Is this a usable email address?
 *
 * The local part and domain are restricted to the characters addresses really
 * use. The old pattern was `[^\s@]+@[^\s@]+\.[A-Za-z]{2,}`, which treats `<`
 * and `>` as ordinary letters — so `<img/src=x/onerror=alert(1)>@a.bb` passed
 * as a valid address and was stored and echoed back.
 */
function isEmailAddress(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length > 160) return false;
  return /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/.test(trimmed);
}

function isPhoneNumber(value) {
  return typeof value === "string" && /^[+()\d][\d\s().-]{5,28}$/.test(value.trim());
}

/**
 * The portal form historically posted `Email` with a capital E. Keep accepting
 * that spelling so cached copies of the old page keep working.
 */
function normalizePayload(payload) {
  if (!isPlainObject(payload)) return payload;
  const normalized = { ...payload };
  if (typeof normalized.Email === "string" && typeof normalized.email !== "string") {
    normalized.email = normalized.Email;
  }
  delete normalized.Email;
  return normalized;
}

function hasControlCharacters(value) {
  return Object.values(value).some(
    (content) => typeof content === "string" && CONTROL_CHARACTERS.test(content)
  );
}

/**
 * Human names for the booking form's required fields, so a validation failure
 * can point at the one that is missing. A message that says "complete all
 * required fields" when a single field is blank makes the visitor re-read the
 * whole form.
 */
const REQUIRED_FIELD_NAMES = {
  name: "your full name",
  gender: "your gender",
  phone: "your phone number",
  email: "your email address",
  department: "your department",
  description: "a short description",
  meetingType: "where the meeting will hold",
  // The unit request forms (contact, software, hardware, portal, training).
  // These are the fields a visitor leaves blank by accident, so each one has
  // to be named plainly in the error rather than printed as a JavaScript key.
  websiteType: "the type of website",
  timeline: "your expected timeline",
  features: "the pages and features you need",
  deviceType: "the type of device",
  makeModel: "the make and model of the device",
  issue: "a description of the problem",
  registrationNumber: "your registration number",
  issueType: "the portal issue you need help with",
  guardianName: "your guardian's name",
  guardianPhone: "your guardian's phone number",
  course: "the course you want to take"
};

function validateMeeting(payload) {
  const value = normalizePayload(payload);
  if (!isPlainObject(value)) return "Please submit a valid request.";

  const required = ["name", "gender", "phone", "email", "department", "description", "meetingType"];
  for (const key of required) {
    if (typeof value[key] !== "string" || !value[key].trim()) {
      // Say which one, rather than making the visitor hunt through the form.
      return `Please provide ${REQUIRED_FIELD_NAMES[key] || "all required fields"}.`;
    }
  }

  if (!isEmailAddress(value.email)) return "Please enter a valid email address.";
  if (!isPhoneNumber(value.phone)) return "Please enter a valid phone number.";
  if (!GENDER_OPTIONS.includes(value.gender)) return "Choose a valid gender option.";
  if (!["facility", "outside"].includes(value.meetingType)) return "Choose a valid meeting type.";

  if (value.meetingType === "outside") {
    if (typeof value.location !== "string" || !value.location.trim()) {
      return "Please provide the meeting location.";
    }
  }

  const limits = { name: 120, phone: 30, email: 120, department: 120, description: 3000, location: 240 };
  for (const [key, maxLength] of Object.entries(limits)) {
    if (value[key] === undefined || value[key] === null) continue;
    if (typeof value[key] !== "string" || value[key].length > maxLength) {
      return "One or more fields are invalid or exceed the allowed length.";
    }
  }

  if (hasControlCharacters(value)) return "One or more fields contain characters that are not allowed.";

  return null;
}

function validateServiceRequest(payload) {
  const value = normalizePayload(payload);
  if (!isPlainObject(value)) return "Please submit a valid request.";

  const serviceType = typeof value.serviceType === "string" ? value.serviceType.trim() : "";
  if (!Object.hasOwn(SERVICE_SCHEMAS, serviceType)) return "Choose a valid service request type.";
  const schema = SERVICE_SCHEMAS[serviceType];

  for (const key of schema.required) {
    if (typeof value[key] !== "string" || !value[key].trim()) {
      // `schema.fields` is a map of key -> maximum length, not a list of
      // objects, so there is no `.label` on it to read. Use the shared names
      // table and fall back to the raw key. This used to call `.find()` on the
      // map and threw a TypeError, so every request that was missing a
      // required field answered 500 instead of saying which field it was —
      // exactly when the visitor most needed the message.
      return `Please provide ${
        REQUIRED_FIELD_NAMES[key] || OPTION_LABELS[key] || key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase()
      }.`;
    }
  }

  if (!isEmailAddress(value.email)) return "Please enter a valid email address.";
  if (value.phone !== undefined && value.phone.trim() && !isPhoneNumber(value.phone)) {
    return "Please enter a valid phone number.";
  }
  if (!GENDER_OPTIONS.includes(value.gender)) return "Choose a valid gender option.";

  for (const [key, maxLength] of Object.entries(schema.fields)) {
    if (value[key] === undefined || value[key] === null) continue;
    if (typeof value[key] !== "string" || value[key].length > maxLength) {
      return "One or more fields are invalid or exceed the allowed length.";
    }
  }

  for (const [key, choices] of Object.entries(schema.options)) {
    if (!choices.includes(value[key])) {
      return `Choose a valid ${OPTION_LABELS[key] || key}.`;
    }
  }

  if (hasControlCharacters(value)) return "One or more fields contain characters that are not allowed.";

  return null;
}

/* ==========================================================================
   4. Messages
   ========================================================================== */

/** The full markup of one unit card, from its <article> to its </article>. */
function findUnitCard(html, unitId) {
  const marker = `data-unit="${unitId}"`;
  const at = html.indexOf(marker);
  if (at < 0) return null;
  const start = html.lastIndexOf("<article", at);
  const end = html.indexOf("</article>", at);
  if (start < 0 || end < 0) return null;
  return html.slice(start, end + "</article>".length);
}

/**
 * HTML-escape a value for interpolation into markup.
 *
 * This is the single escaper for the whole file. It used to be declared twice
 * (here and further down with a regex body); the second declaration won for
 * every caller, which meant the version a reader found first was not the one
 * that ran. It also has to survive non-strings — content values come from the
 * database and may be null.
 */
function escapeHtml(value) {
  return String(value === null || value === undefined ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function clean(value) {
  return typeof value === "string" ? value.trim() : "";
}

function renderText(heading, details) {
  return `${heading}\n\n${details.map(([label, value]) => `${label}: ${value}`).join("\n\n")}`;
}

function renderHtml(heading, details, receivedAt) {
  const rows = details
    .map(
      ([label, value]) => `
        <tr>
          <th align="left" style="padding:10px 14px;border-bottom:1px solid #e5e5e5;vertical-align:top;width:210px;font:600 13px Arial,sans-serif;color:#111;">${escapeHtml(label)}</th>
          <td style="padding:10px 14px;border-bottom:1px solid #e5e5e5;font:400 13px/1.6 Arial,sans-serif;color:#222;white-space:pre-wrap;">${escapeHtml(value)}</td>
        </tr>`
    )
    .join("");

  return `<!doctype html>
<html lang="en"><body style="margin:0;padding:24px;background:#f5f5f5;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:680px;margin:0 auto;background:#fff;border:1px solid #e5e5e5;border-radius:8px;">
    <tr><td style="padding:22px 24px;border-bottom:1px solid #e5e5e5;">
      <div style="font:700 11px Arial,sans-serif;letter-spacing:1.4px;color:#111;">ICT INNOVATION CENTER</div>
      <div style="font:400 11px Arial,sans-serif;color:#555;margin-top:3px;">University of Nigeria, Nsukka</div>
      <h1 style="margin:14px 0 0;font:700 20px Arial,sans-serif;color:#111;">${escapeHtml(heading)}</h1>
      <div style="font:400 12px Arial,sans-serif;color:#666;margin-top:6px;">Received ${escapeHtml(receivedAt)}</div>
    </td></tr>
    <tr><td><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows}</table></td></tr>
    <tr><td style="padding:16px 24px;font:400 11px/1.6 Arial,sans-serif;color:#666;">
      Sent automatically by the ICT Innovation Center website. Reply directly to this email to answer the sender.
    </td></tr>
  </table>
</body></html>`;
}

function meetingMessage(payload, receivedAt = new Date()) {
  const typeLabel = payload.meetingType === "outside" ? "On-site meeting" : "Facility meeting";
  const details = [
    ["Meeting type", typeLabel],
    ["Name", clean(payload.name)],
    ["Gender", payload.gender],
    ["Email", clean(payload.email)],
    ["Phone number", clean(payload.phone)],
    ["Department / company", clean(payload.department)],
    ...(payload.meetingType === "outside" ? [["Location", clean(payload.location)]] : []),
    ["Meeting description", clean(payload.description)],
    ["Submitted", receivedAt.toISOString()]
  ];

  const heading = `New ${payload.meetingType === "outside" ? "on-site" : "facility"} meeting request`;
  return {
    kind: "meeting",
    subject: `Meeting request — ${clean(payload.name)}`,
    replyTo: clean(payload.email),
    heading,
    details,
    text: renderText(heading, details),
    html: renderHtml(heading, details, receivedAt.toUTCString())
  };
}

const SERVICE_LABELS = {
  contact: "contact message",
  software: "Software Unit request",
  hardware: "Hardware Unit request",
  portal: "Portal Unit request",
  training: "Training Unit registration"
};

const COURSE_NAMES = {
  basic: "Basic Computer",
  coding: "Coding"
};

const DETAIL_LABELS = [
  ["name", "Name"],
  ["gender", "Gender"],
  ["email", "Email"],
  ["phone", "Phone number"],
  ["guardianName", "Guardian’s name"],
  ["guardianPhone", "Guardian’s phone number"],
  ["department", "Department / company"],
  ["registrationNumber", "Student registration number"],
  ["websiteType", "Website type"],
  ["timeline", "Expected timeline"],
  ["features", "Pages and features"],
  ["deviceType", "Device type"],
  ["makeModel", "Make and model"],
  ["issueType", "Portal issue"],
  ["course", "Course"],
  ["issue", "Issue description"],
  ["description", "Description"],
  ["domainHosting", "Domain or hosting details"],
  ["details", "Additional details"]
];

function serviceMessage(payload, receivedAt = new Date()) {
  const labelOverrides = {};
  const valueOverrides = {};

  if (payload.serviceType === "software") {
    // For software requests "description" describes the project, not the message.
    labelOverrides.description = "Project description";
  }
  if (payload.serviceType === "training") {
    labelOverrides.description = "Additional notes";
    valueOverrides.course = COURSE_NAMES[payload.course] || clean(payload.course);
  }

  const details = [];
  for (const [key, label] of DETAIL_LABELS) {
    const value = key in valueOverrides ? valueOverrides[key] : clean(payload[key]);
    if (!value) continue;
    details.push([labelOverrides[key] || label, value]);
  }
  details.push(["Submitted", receivedAt.toISOString()]);

  const label = SERVICE_LABELS[payload.serviceType] || "request";
  const heading = `New ${label}`;
  const subject = `${label[0].toUpperCase()}${label.slice(1)} — ${clean(payload.name)}`;

  return {
    kind: payload.serviceType,
    subject,
    replyTo: clean(payload.email),
    heading,
    details,
    text: renderText(heading, details),
    html: renderHtml(heading, details, receivedAt.toUTCString())
  };
}

/* ==========================================================================
   5. Delivery
   --------------------------------------------------------------------------
   Requests leave the site in one of two ways:

     1. `resend` — emailed to the Innovation inbox through Resend's HTTP API.
     2. `file`   — appended to data/submissions/YYYY-MM.ndjson as JSON Lines.

   In `auto` mode email is used when Resend is configured and the local store
   otherwise, so a freshly cloned copy is fully functional before email has
   been set up and nothing a visitor sends is ever silently lost.
   ========================================================================== */

function resendConfigured() {
  return Boolean(
    config.resendApiKey &&
      config.resendFromEmail &&
      isEmailAddress(config.resendFromEmail) &&
      isEmailAddress(config.innovationEmail)
  );
}

async function sendWithResend(message, to = config.innovationEmail, timeoutMs = 12_000) {
  let response;
  try {
    // RESUMD_API_URL is only for tests pointing at a stand-in; it is not
    // documented configuration and defaults to the real endpoint.
    response = await fetch(config.resendApiUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.resendApiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: config.resendFromEmail,
        to: [to],
        subject: message.subject,
        text: message.text,
        html: message.html,
        ...(message.replyTo ? { reply_to: message.replyTo } : {})
      }),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    console.error("[mail] Resend request failed:", error.message);
    return {
      ok: false,
      status: 502,
      error: "The email service could not be reached. Please try again in a moment."
    };
  }

  if (!response.ok) {
    const providerMessage = await response.text().catch(() => "");
    console.error(`[mail] Resend returned ${response.status}: ${providerMessage.slice(0, 500)}`);
    return {
      ok: false,
      status: 502,
      error: "Email delivery failed. Please try again later."
    };
  }

  return { ok: true, channel: "email" };
}

function emailjsConfigured() {
  return Boolean(
    config.emailjsServiceId &&
      config.emailjsTemplateId &&
      (config.emailjsPrivateKey || config.emailjsPublicKey)
  );
}

/**
 * Send one email through EmailJS.
 *
 * EmailJS sends a *template*, not a rendered message: the template lives in
 * their dashboard and receives the variables below. So the wording of every
 * email the Center sends is editable without touching this code, which is what
 * the Center asked for.
 *
 * Everything a template might reasonably want is passed: to/subject/message
 * plus the structured fields, so a template can lay the meeting out as a table
 * or as prose without the server changing.
 */
async function sendWithEmailJs(message, to = config.innovationEmail, timeoutMs = 15_000) {
  if (!emailjsConfigured()) {
    return {
      ok: false,
      status: 503,
      error: "Email is not configured yet. Please try again later."
    };
  }

  const templateParams = {
    // The three every EmailJS template needs.
    to_email: to,
    to_name: "",
    subject: message.subject,
    message: message.text,
    // Useful for a designed template.
    heading: message.heading || "",
    reply_to: message.replyTo || config.mailFromEmail || config.innovationEmail,
    // The name the recipient sees. It used to be hard-coded, and the template's
    // "from" address was whatever mailbox the EmailJS service is connected to —
    // which is how a student's confirmation appeared to come from the Zoom
    // login. MAIL_FROM_EMAIL/MAIL_FROM_NAME name the Centre's own mailbox.
    from_name: config.mailFromName,
    from_email: config.mailFromEmail,
    ...(message.testMode
      ? {
          // Never let a redirected test read like the real thing.
          subject: `[TEST — would go to ${message.intendedRecipient}] ${message.subject}`,
          heading: `TEST MESSAGE — for ${message.intendedRecipient}`,
          message:
            `This is a test copy. In normal use this message goes to ${message.intendedRecipient}.\n\n` +
            message.text
        }
      : {}),
    // A plain list of the detail rows, and each one by name.
    details_text: (message.details || []).map(([label, value]) => `${label}: ${value}`).join("\n"),
    details_html: (message.details || [])
      .map(([label, value]) => `<tr><td style="padding-right:14px;color:#555;">${escapeHtml(String(label))}</td><td>${escapeHtml(String(value))}</td></tr>`)
      .join(""),
    ...(message.variables || {})
  };

  let response;
  try {
    response = await fetch(`${config.emailjsApiUrl}/email/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        service_id: config.emailjsServiceId,
        template_id: config.emailjsTemplateId,
        user_id: config.emailjsPublicKey,
        // The private key authorises server-side sending so it does not need
        // to be exposed in a browser.
        ...(config.emailjsPrivateKey ? { accessToken: config.emailjsPrivateKey } : {}),
        template_params: templateParams
      }),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    const timedOut = error && (error.name === "TimeoutError" || error.name === "AbortError");
    return {
      ok: false,
      status: timedOut ? 504 : 502,
      error: timedOut
        ? "EmailJS did not answer in time."
        : `Could not reach EmailJS: ${error.message}`
    };
  }

  if (response.ok) return { ok: true, channel: "email", to };

  const body = await response.text().catch(() => "");
  // EmailJS answers with a short plain-text reason; those words are the most
  // useful thing to show an operator, so they are passed through.
  return {
    ok: false,
    status: response.status,
    error: `EmailJS refused the message (${response.status})${body ? `: ${body.slice(0, 300)}` : "."}`
  };
}

/* ==========================================================================
   SMTP — mail from the Center's own mailbox
   ========================================================================== */

function smtpConfigured() {
  return Boolean(config.smtpHost && config.smtpUser && config.smtpPass);
}

/**
 * The message as plain text, and as a simple HTML body.
 *
 * EmailJS received these fields and a template laid them out. SMTP has no
 * template, so the layout lives here: a heading, the body, then the detail rows
 * as a table. The wording still comes from the message builders, so the two
 * channels stay identical.
 */
function smtpText(message) {
  const lines = [];
  if (message.heading) lines.push(message.heading.toUpperCase(), "");
  if (message.text) lines.push(message.text, "");
  for (const [label, value] of message.details || []) {
    lines.push(`${label}: ${value}`);
  }
  lines.push("", `— ${config.smtpFromName}`, "University of Nigeria, Nsukka");
  return lines.join("\n");
}

function smtpHtml(message) {
  const rows = (message.details || [])
    .map(
      ([label, value]) =>
        `<tr><td style="padding:6px 18px 6px 0;color:#555;vertical-align:top;white-space:nowrap;">${escapeHtml(String(label))}</td>` +
        `<td style="padding:6px 0;color:#111;">${escapeHtml(String(value))}</td></tr>`
    )
    .join("");
  return `<!doctype html>
<html><body style="margin:0;padding:24px;background:#f6f6f6;font-family:Arial,Helvetica,sans-serif;color:#111;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #dedede;">
    <tr><td style="padding:22px 26px;border-bottom:1px solid #dedede;">
      <p style="margin:0;font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:#555;">ICT Innovation Center · University of Nigeria, Nsukka</p>
      ${message.heading ? `<h1 style="margin:10px 0 0;font-size:20px;line-height:1.3;">${escapeHtml(message.heading)}</h1>` : ""}
    </td></tr>
    <tr><td style="padding:22px 26px;">
      <p style="margin:0 0 16px;font-size:15px;line-height:1.6;white-space:pre-line;">${escapeHtml(message.text || "")}</p>
      ${rows ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:8px;font-size:14px;border-top:1px solid #eee;">${rows}</table>` : ""}
    </td></tr>
    <tr><td style="padding:16px 26px;border-top:1px solid #dedede;font-size:12px;color:#555;">
      ${escapeHtml(config.smtpFromName)} · University of Nigeria, Nsukka
    </td></tr>
  </table>
</body></html>`;
}

/**
 * A minimal SMTP client, enough for one plain message.
 *
 * The project has no dependencies, so this speaks the protocol directly:
 * greet, EHLO, STARTTLS (when offered), AUTH LOGIN, MAIL FROM, RCPT TO, DATA.
 * Implicit TLS (port 465) and STARTTLS (587) are both handled, because Google
 * accepts either and an operator may paste whichever their provider documents.
 *
 * It is written as one straight-line conversation rather than a state machine:
 * each step waits for its own reply before sending the next command. An earlier
 * version tracked stages separately and lost its place whenever a server split
 * a multi-line EHLO reply across two packets.
 *
 * On failure it returns the server's own words. That matters here: the whole
 * reason EmailJS was wrong is that it answered "OK" and delivered nothing, so
 * "535 5.7.8 Username and Password not accepted" is worth far more than a guess.
 */
async function smtpSend({ to, subject, text, html, replyTo, fromName, fromEmail }, timeoutMs = 25_000) {
  const tls = require("node:tls");
  const net = require("node:net");

  const host = config.smtpHost;
  const port = config.smtpPort;
  const transcript = [];

  /** Read one SMTP reply: its code and its text, following "250-" continuations. */
  function makeReader(socket) {
    let buffer = "";
    let waiter = null;
    const queued = [];

    function parse() {
      // A reply is one or more lines; the last one has a space after the code.
      while (true) {
        const lines = buffer.split("\r\n");
        let endIndex = -1;
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i];
          if (/^\d{3} /.test(line)) {
            endIndex = i;
            break;
          }
        }
        if (endIndex === -1) return null;
        const replyLines = lines.slice(0, endIndex + 1);
        buffer = lines.slice(endIndex + 1).join("\r\n");
        const code = Number(replyLines[replyLines.length - 1].slice(0, 3));
        const text = replyLines.map((line) => line.slice(4)).join(" ");
        return { code, text };
      }
    }

    function deliver(reply) {
      transcript.push(`${reply.code} ${reply.text}`.slice(0, 200));
      if (waiter) {
        const resolve = waiter;
        waiter = null;
        resolve(reply);
      } else {
        queued.push(reply);
      }
    }

    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let reply = parse();
      while (reply) {
        deliver(reply);
        reply = parse();
      }
    });

    return {
      read(timeout) {
        if (queued.length) return Promise.resolve(queued.shift());
        return new Promise((resolve, reject) => {
          waiter = resolve;
          const timer = setTimeout(
            () => reject(new Error(`the mail server stopped answering ${timeout ? `(${timeout})` : ""}`)),
            timeoutMs
          );
          timer.unref?.();
          // Clear the timer once the reply lands.
          const original = waiter;
          waiter = (reply) => {
            clearTimeout(timer);
            original(reply);
          };
        });
      }
    };
  }

  let socket = null;
  let reader = null;

  const open = () =>
    new Promise((resolve, reject) => {
      if (port === 465) {
        const secure = tls.connect({ host, port, servername: host }, () => resolve(secure));
        secure.on("error", reject);
      } else {
        const plain = net.connect({ host, port });
        plain.once("connect", () => resolve(plain));
        plain.on("error", reject);
      }
    });

  const upgrade = () =>
    new Promise((resolve, reject) => {
      const secure = tls.connect({ socket, host, servername: host }, () => {
        socket.removeAllListeners("data");
        resolve(secure);
      });
      secure.on("error", reject);
    });

  try {
    socket = await open();
    reader = makeReader(socket);

    const expect = async (codes, label) => {
      const reply = await reader.read(label);
      if (!codes.includes(reply.code)) {
        throw new Error(`${label} was refused: ${reply.code} ${reply.text}`);
      }
      return reply;
    };

    const write = (line) => socket.write(`${line}\r\n`);

    await expect([220], "the greeting");

    // EHLO: remember whether the server offers STARTTLS and AUTH LOGIN.
    write(`EHLO ${host}`);
    let ehlo = await expect([250], "EHLO");
    let capabilities = ehlo.text.toUpperCase();

    if (port !== 465 && capabilities.includes("STARTTLS")) {
      write("STARTTLS");
      await expect([220], "STARTTLS");
      socket = await upgrade();
      reader = makeReader(socket);
      write(`EHLO ${host}`);
      ehlo = await expect([250], "EHLO after STARTTLS");
      capabilities = ehlo.text.toUpperCase();
    }

    write("AUTH LOGIN");
    await expect([334], "AUTH LOGIN");
    write(Buffer.from(config.smtpUser).toString("base64"));
    await expect([334], "the username");
    write(Buffer.from(config.smtpPass).toString("base64"));
    const auth = await reader.read("the password");
    if (auth.code !== 235) {
      // Google's usual answers, spelled out, because they each have one cause.
      const hint = /5\.7\.8|Username and Password not accepted/i.test(auth.text)
        ? " — Google rejected the password. An ordinary account password will not work: turn on 2-Step Verification and create an App password, then put that in SMTP_PASS."
        : /Application-specific password required/i.test(auth.text)
          ? " — Google requires an App password for this account."
          : "";
      throw new Error(`sign-in was refused: ${auth.code} ${auth.text}${hint}`);
    }

    write(`MAIL FROM:<${fromEmail}>`);
    await expect([250], "MAIL FROM");
    write(`RCPT TO:<${to}>`);
    const rcpt = await reader.read("RCPT TO");
    if (rcpt.code !== 250 && rcpt.code !== 251) {
      throw new Error(`the mail server would not accept ${to}: ${rcpt.code} ${rcpt.text}`);
    }
    write("DATA");
    await expect([354], "DATA");

    const messageId = `<${nodeCrypto.randomUUID()}@${fromEmail.split("@")[1] || "unn.edu.ng"}>`;
    const headers = [
      `From: ${fromName} <${fromEmail}>`,
      `To: ${to}`,
      replyTo ? `Reply-To: ${replyTo}` : "",
      `Subject: ${mimeHeader(subject)}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: ${messageId}`,
      "MIME-Version: 1.0",
      "X-Mailer: ICT Innovation Center website"
    ].filter(Boolean);

    let body;
    if (html) {
      const boundary = `b${nodeCrypto.randomBytes(8).toString("hex")}`;
      headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
      body = [
        `--${boundary}`,
        'Content-Type: text/plain; charset="utf-8"',
        "Content-Transfer-Encoding: 8bit",
        "",
        dotStuff(text || ""),
        `--${boundary}`,
        'Content-Type: text/html; charset="utf-8"',
        "Content-Transfer-Encoding: 8bit",
        "",
        dotStuff(html),
        `--${boundary}--`
      ].join("\r\n");
    } else {
      headers.push('Content-Type: text/plain; charset="utf-8"', "Content-Transfer-Encoding: 8bit");
      body = dotStuff(text || "");
    }

    write(`${headers.join("\r\n")}\r\n\r\n${body}`);
    write(".");
    await expect([250], "sending the message");

    write("QUIT");
    socket.end();
    return { ok: true, channel: "email", to };
  } catch (error) {
    try {
      if (socket && !socket.destroyed) socket.destroy();
    } catch {
      // A socket that is already gone needs no closing.
    }
    return { ok: false, error: error.message, transcript };
  }
}

/** Encode a header value that may contain non-ASCII (department names, em dashes). */
function mimeHeader(value) {
  const text = String(value || "").replace(/[\r\n]+/g, " ");
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7E]*$/.test(text)) return text;
  return `=?UTF-8?B?${Buffer.from(text, "utf8").toString("base64")}?=`;
}

/**
 * SMTP refuses any line longer than 998 bytes (RFC 5321 §4.5.3.1.6).
 *
 * A one-line HTML body is easily longer than that, and a real mail server
 * answers "500 Line too long" and rejects the whole message. Long lines are
 * folded at the last space before the limit, which both plain text and HTML
 * tolerate: whitespace collapses in HTML, and a text reader sees a soft wrap.
 */
function foldLines(text, limit = 900) {
  const source = String(text || "").replace(/\r?\n/g, "\r\n");
  return source
    .split("\r\n")
    .map((line) => {
      let rest = line;
      const out = [];
      while (rest.length > limit) {
        // Prefer a space, so a tag or a word is never cut in half.
        let cut = rest.lastIndexOf(" ", limit);
        if (cut < limit / 2) cut = limit;
        out.push(rest.slice(0, cut));
        rest = rest.slice(cut).replace(/^ /, "");
      }
      out.push(rest);
      return out.join("\r\n");
    })
    .join("\r\n");
}

/** A line starting with "." would end the DATA block, so it is doubled. */
function dotStuff(text) {
  return foldLines(String(text || "")).replace(/^\./gm, "..");
}

function storeLocally(message, payload, to = config.innovationEmail, date = new Date()) {
  const month = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
  const filePath = path.join(config.dataDir, "submissions", `${month}.ndjson`);

  const record = {
    id: nodeCrypto.randomUUID(),
    receivedAt: date.toISOString(),
    kind: message.kind,
    to,
    subject: message.subject,
    replyTo: message.replyTo || null,
    details: Object.fromEntries(message.details),
    text: message.text,
    payload
  };

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  console.log(`[mail] Stored ${record.kind} request ${record.id} in ${path.relative(ROOT, filePath)}`);

  return { ok: true, channel: "file", id: record.id };
}

/**
 * Deliver one message. `to` defaults to the Innovation inbox; pass a student
 * address to send them a notification or update.
 */
/**
 * Where a message really goes.
 *
 * Three things are settled here, once, for every channel:
 *
 *   1. In test mode everything goes to MAIL_TEST_RECIPIENT. The real address is
 *      carried on the message so the officer can see who *would* have received
 *      it, and repeated in the log.
 *   2. An address the mail plan cannot deliver to (EmailJS's free plan only
 *      reaches the verified address) is not pretended to be deliverable: the
 *      message is written to data/submissions with a reason, and the caller is
 *      told "file", not "email".
 *   3. The display sender is configurable, so mail shows the Centre's mailbox
 *      instead of whatever address the EmailJS service happens to be tied to.
 */
function resolveRecipient(to) {
  const wanted = String(to || "").trim();

  if (config.mailTestMode && config.mailTestRecipient && isEmailAddress(config.mailTestRecipient)) {
    return { sendTo: config.mailTestRecipient, intended: wanted, reason: "test-mode" };
  }

  const allow = config.mailRecipientAllowlist;
  if (allow.length && wanted && isEmailAddress(wanted) && !allow.includes(wanted.toLowerCase())) {
    return {
      sendTo: "",
      intended: wanted,
      reason:
        `The mail plan can only deliver to ${allow.join(", ")}, so this message was not emailed to ${wanted}. ` +
        `Add the address to MAIL_RECIPIENT_ALLOWLIST once it is verified in EmailJS, or upgrade the plan.`
    };
  }

  return { sendTo: wanted, intended: wanted, reason: "" };
}

async function deliver(message, payload, to = config.innovationEmail) {
  const target = resolveRecipient(to);

  if (target.reason && !target.sendTo) {
    // Cannot reach them. Keep the message, say why, and never claim it was sent.
    console.warn(`[mail] not sending "${message.subject}" to ${target.intended}: ${target.reason}`);
    const stored = storeLocally({ ...message, undeliverable: target.reason }, payload, target.intended);
    return { ...stored, channel: "file", undeliverable: target.reason };
  }

  const original = to;
  to = target.sendTo || to;
  if (target.reason === "test-mode") {
    // Test mode must not fork the code path, only the address.
    console.log(`[mail] TEST MODE — "${message.subject}" would go to ${target.intended}; sent to ${to} instead`);
    payload = {
      ...(payload || {}),
      testMode: true,
      intendedRecipient: target.intended
    };
    message = { ...message, testMode: true, intendedRecipient: target.intended };
  }

  if (config.emailMode === "file") return storeLocally(message, payload, to);

  // SMTP first when it is set up and chosen: it is the only channel that can
  // reach a client at any address from the Center's own mailbox.
  if (config.emailMode === "smtp" || (config.emailMode === "auto" && smtpConfigured())) {
    if (!smtpConfigured()) {
      return {
        ok: false,
        status: 503,
        error: "SMTP is not configured. Set SMTP_HOST, SMTP_USER and SMTP_PASS in .env."
      };
    }
    const smtpResult = await smtpSend({
      to,
      subject: message.subject,
      text: smtpText(message),
      html: smtpHtml(message),
      replyTo: message.replyTo || config.mailFromEmail || config.innovationEmail,
      fromName: config.smtpFromName,
      fromEmail: config.smtpFromEmail
    });
    return smtpResult;
  }

  // EmailJS first when it is set up: the Center edits the wording in EmailJS's
  // dashboard, so it is the one they can maintain themselves.
  if (emailjsConfigured() && config.emailMode !== "resend") {
    const result = await sendWithEmailJs(message, to);
    if (result.ok) return result;
    if (config.emailMode === "emailjs") return result;
    if (config.isProduction) return result;
    console.warn(`[mail] EmailJS failed (${result.error}); trying the next channel.`);
  }

  if (config.emailMode === "emailjs") {
    return {
      ok: false,
      status: 503,
      error: "EmailJS is not configured. Set EMAILJS_SERVICE_ID, EMAILJS_TEMPLATE_ID and EMAILJS_PUBLIC_KEY in .env."
    };
  }

  if (config.emailMode === "resend") {
    if (!resendConfigured()) {
      return {
        ok: false,
        status: 503,
        error: "Email is not configured yet. Please try again later."
      };
    }
    return sendWithResend(message, to);
  }

  // auto
  if (resendConfigured()) {
    const result = await sendWithResend(message, to);
    if (result.ok || config.isProduction) return result;
    console.warn("[mail] Falling back to the local submission store.");
    return storeLocally(message, payload, to);
  }

  return storeLocally(message, payload, to);
}

function deliveryLabel() {
  if (config.emailMode === "file") return "local";
  // SMTP is the channel that reaches an arbitrary client; say so plainly, so a
  // check of /api/health answers "will a client at gmail.com receive this?".
  if (config.emailMode === "smtp" || (config.emailMode === "auto" && smtpConfigured())) {
    return smtpConfigured() ? `smtp (${config.smtpHost})` : "smtp NOT configured — no email will be sent";
  }
  if (config.emailMode === "resend") return "email";
  return resendConfigured() ? "email" : "local";
}

/**
 * Await one delivery and describe it truthfully.
 *
 *   channel: "email" — Resend accepted the message and it is on its way.
 *   channel: "file"  — no key is configured, so it was written to
 *                      data/submissions/ instead. The caller must say that
 *                      rather than telling the person they were emailed.
 */
async function deliverAndDescribe(message, payload, to = config.innovationEmail) {
  try {
    const result = await deliver(message, payload, to);
    if (result && result.ok) {
      return {
        address: to,
        channel: result.channel,
        // Present when the message was kept instead of sent, and why.
        error: result.undeliverable || ""
      };
    }
    // `transcript` is the SMTP conversation. It is attached when a mail server
    // gave a reason, so the officer sees "535 5.7.8 ..." instead of "failed".
    const detail = result && result.error ? result.error : "Delivery failed.";
    const trail = result && Array.isArray(result.transcript) && result.transcript.length
      ? ` Server said: ${result.transcript.slice(-2).join(" | ")}`
      : "";
    return { address: to, channel: null, error: `${detail}${trail}` };
  } catch (error) {
    return { address: to, channel: null, error: error.message };
  }
}

/* ==========================================================================
   6. Rate limiting
   ========================================================================== */

function createLimiter({ windowMs, max }) {
  const hits = new Map();

  const timer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) {
      if (entry.resetAt <= now) hits.delete(key);
    }
  }, windowMs);
  timer.unref();

  return {
    check(key, now = Date.now()) {
      const entry = hits.get(key);
      if (!entry || entry.resetAt <= now) {
        hits.set(key, { count: 1, resetAt: now + windowMs });
        return { allowed: true, retryAfterSeconds: 0 };
      }
      entry.count += 1;
      if (entry.count > max) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000))
        };
      }
      return { allowed: true, retryAfterSeconds: 0 };
    }
  };
}

const rateLimiter = createLimiter(config.rateLimit);
// The per-desk budget is counted separately from the general submission budget,
// so twelve visits to one unit's page never locks that unit out for everybody.
const deskLimiter = createLimiter(config.rateLimit);
const lookupLimiter = createLimiter(config.lookupRateLimit);

/* ==========================================================================
   7. Portal service desk
   --------------------------------------------------------------------------
   The student-portal workflow lives here:

     1. Identify  — the student enters a registration number and full name.
                    The name is matched against the name on record for that
                    number; a mismatch is reported, not silently accepted.
     2. Confirm   — the details the university holds (department, gender,
                    phone, email, level) are shown for the student to confirm.
     3. Issue     — the student picks an issue. Staff instructions stay private.
     4. Describe  — the student explains the problem and submits the report.
     5. Dispatch  — the ticket is stored for the CMS; Portal staff write a reply
                    and choose the next step.

   STUDENT RECORDS
   ---------------
   Every lookup reads STUDENT_RECORDS_FILE (defaults to the bundled synthetic
   25,000-record test roster). The old Google Form sample is no longer loaded.
   Replace the file with verified real student records through .env; the API
   refuses to start if the configured roster cannot be read.

   ========================================================================== */

/* -------------------------------------------------------------------------- */
/* Synthetic roster is loaded from test-roster/students.json (or .env).       */
/* -------------------------------------------------------------------------- */

/* Portal issue catalogue                                                     */
/* -------------------------------------------------------------------------- */

// Public issue labels and summaries are kept separate from CMS-only messages.

const issuesById = new Map(PORTAL_ISSUES.map((issue) => [issue.id, issue]));

function normalizeRegistrationNumber(value) {
  return String(value || "")
    .toUpperCase()
    .replace(/^UNN[/\s-]*/, "")
    .replace(/\s+/g, "")
    .replace(/-/g, "/");
}

function loadStudentRecords() {
  const records = new Map();

  const add = (record) => {
    if (!record || typeof record !== "object") return;
    const key = normalizeRegistrationNumber(record.registrationNumber);
    if (!key || typeof record.fullName !== "string") return;
    records.set(key, {
      registrationNumber: String(record.registrationNumber).trim(),
      fullName: record.fullName.trim(),
      aliases: Array.isArray(record.aliases) ? record.aliases.filter((name) => typeof name === "string" && name.trim()).slice(0, 10).map((name) => name.trim().slice(0, 120)) : [],
      department: String(record.department || "").trim(),
      faculty: String(record.faculty || "").trim(),
      programme: String(record.programme || "").trim(),
      gender: String(record.gender || "").trim(),
      phone: String(record.phone || "").trim(),
      email: String(record.email || "").trim(),
      level: String(record.level || "").trim(),
      photo: String(record.photo || "").trim(),
      synthetic: record.synthetic === true,
      ownerRecord: record.ownerRecord === true
    });
  };

  if (config.studentRecordsFile) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.resolve(config.studentRecordsFile), "utf8"));
      const list = Array.isArray(parsed) ? parsed : parsed.students;
      if (!Array.isArray(list)) throw new Error("expected a JSON array of student records");
      list.forEach(add);
      let ownerRecordLoaded = false;
      const ownerJson = String(process.env.PORTAL_OWNER_RECORD_JSON || "").trim();
      const ownerPhotoBase64 = String(process.env.PORTAL_OWNER_PHOTO_BASE64 || "").trim();
      const ownerSource = ownerJson
        ? JSON.parse(ownerJson)
        : (config.portalOwnerRecordFile
          ? JSON.parse(fs.readFileSync(path.resolve(config.portalOwnerRecordFile), "utf8"))
          : null);
      if (ownerSource) {
        const owner = { ...ownerSource };
        if (ownerPhotoBase64) {
          const ownerPhotoPath = path.join("/tmp", "ict-portal-owner-photo.jpg");
          fs.writeFileSync(ownerPhotoPath, Buffer.from(ownerPhotoBase64, "base64"), { mode: 0o600 });
          owner.photo = ownerPhotoPath;
        }
        if (!owner.fullName || !owner.registrationNumber || !emailDomainAllowed(owner.email)) {
          throw new Error("PORTAL_OWNER_RECORD_FILE needs name, registration number and a @unn.edu.ng email");
        }
        // A private record may be used for lookup before a photo is enrolled.
        // The face endpoint still refuses it until a real private photo exists.
        // Keep the live roster at exactly 25,000: replace a colliding dummy,
        // otherwise drop the last synthetic entry before adding the owner.
        const ownerKey = normalizeRegistrationNumber(owner.registrationNumber);
        if (!records.has(ownerKey)) {
          let lastSynthetic = "";
          for (const [key, student] of records) if (student.synthetic) lastSynthetic = key;
          if (lastSynthetic) records.delete(lastSynthetic);
        }
        add({ ...owner, synthetic: false, ownerRecord: true });
        ownerRecordLoaded = true;
      }
      console.log(`[portal] Loaded ${records.size} student record(s) from ${config.studentRecordsFile}`);
      const bundledSample = path.resolve(config.studentRecordsFile) === path.join(ROOT, "test-roster", "students.json");
      const sample = bundledSample && !ownerRecordLoaded && records.size > 0 &&
        [...records.values()].every((student) => student.synthetic);
      return { records, source: config.studentRecordsFile, sample };
    } catch (error) {
      // A broken configured register must never silently become an old sample
      // roster with unrelated addresses or let an officer mistake it for live.
      throw new Error(`Portal register could not load: ${error.message}`);
    }
  }

  throw new Error("No student roster was configured. Set STUDENT_RECORDS_FILE in .env.");
}

const studentDirectory = loadStudentRecords();
const studentRecords = studentDirectory.records;
const studentRecordsAreSample = studentDirectory.sample;

/** The fields of a student record that the browser is allowed to see. */
function maskStudentPhone(value) {
  const digits = String(value || "").replace(/\D/g, "");
  return digits ? `***${digits.slice(-4)}` : "";
}

function maskStudentEmail(value) {
  const email = String(value || "").trim();
  const at = email.lastIndexOf("@");
  return at > 0 ? `${email[0]}***${email.slice(at)}` : "";
}

function hasEnrolledPhoto(student) {
  if (student.synthetic || !student.photo) return false;
  try { return fs.statSync(path.resolve(ROOT, student.photo)).isFile(); } catch { return false; }
}

function publicStudent(student) {
  const photoEnrolled = hasEnrolledPhoto(student);
  const studentEmail = studentEmailFor(student) || student.email || "";
  return {
    registrationNumber: student.registrationNumber,
    fullName: student.fullName,
    department: student.department,
    faculty: student.faculty,
    programme: student.programme,
    gender: student.gender,
    phone: maskStudentPhone(student.phone),
    email: emailDomainAllowed(studentEmail) ? maskStudentEmail(studentEmail) : "",
    level: student.level,
    synthetic: student.synthetic,
    // Never expose a private enrolled photo before the identity check.
    photo: student.synthetic ? student.photo : (photoEnrolled ? "/assets/student-avatar.svg" : ""),
    photoEnrolled
  };
}

/* --- Name matching -------------------------------------------------------- */

function nameTokens(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z\s']/g, " ")
    .replace(/'/g, "")
    .split(/\s+/)
    .filter(Boolean);
}

function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;

  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(current[j - 1] + 1, previous[j] + 1, previous[j - 1] + cost);
    }
    previous = current;
  }
  return previous[b.length];
}

function nameSimilarity(a, b) {
  const longest = Math.max(a.length, b.length);
  return longest === 0 ? 1 : 1 - levenshtein(a, b) / longest;
}

/**
 * Compare the name a visitor typed with the name on record. Order is ignored
 * (surname first is common), middle names are optional, and small spelling
 * differences are tolerated. Anything beyond that is a mismatch.
 */
function namesMatch(entered, onRecord) {
  const typed = nameTokens(entered);
  const record = nameTokens(onRecord);
  if (typed.length < 2 || record.length < 2) return false;

  const sortedTyped = [...typed].sort().join(" ");
  const sortedRecord = [...record].sort().join(" ");
  if (sortedTyped === sortedRecord) return true;

  // A name typed only as initials says nothing about who this is, and it is
  // what someone guessing at a registration number would type. Two whole parts
  // are the floor, before initials are allowed to stand in for anything.
  if (!hasTwoWholeParts(typed) || !hasTwoWholeParts(record)) {
    return sortedTyped === sortedRecord;
  }

  // Every part of one name appears, whole, in the other — the middle-name
  // case, in either direction.
  const [shorter, longer] = typed.length <= record.length ? [typed, record] : [record, typed];
  if (shorter.length >= 2 && shorter.every((token) => longer.includes(token))) return true;

  // A middle name recorded as an initial, when the student writes it out.
  // A roster that stores "Peace C. Okafor" must still find the student who
  // types "Peace Chidinma Okafor"; the single letter and the full name are the
  // same part of the same name, and rejecting it sends them to the Centre for
  // nothing. A student typing only "Peace Okafor" changes nothing either way.
  if (matchesWithInitials(typed, record)) return true;

  return nameSimilarity(sortedTyped, sortedRecord) >= 0.86;
}

/** Does this name contain at least two parts that are not just an initial? */
function hasTwoWholeParts(name) {
  return name.filter((token) => token.length > 1).length >= 2;
}

/**
 * Do two names agree once single-letter tokens are treated as initials?
 *
 * "C" may stand for "Chidinma", so a lone letter on one side matches a whole
 * word on the other. Two single letters are never matched to anything: a name
 * written as initials only ("P. C. O.") says nothing about who this is, and the
 * portal already refuses a one-part name above.
 */
function matchesWithInitials(typed, record) {
  const parts = (name) =>
    name.filter((token) => token.length > 1).concat(
      name.filter((token) => token.length === 1).map((token) => ({ initial: token }))
    );

  const a = parts(typed);
  const b = parts(record);

  // Pair whole words with whole words first; what is left is initials against
  // words, and that is the only place a single letter is allowed to stand in.
  const spareA = a.filter((entry) => typeof entry === "string");
  const spareB = b.filter((entry) => typeof entry === "string");
  const usedA = new Set();
  const usedB = new Set();

  for (const word of spareA) {
    const hit = spareB.find((other, index) => !usedB.has(index) && other === word);
    if (hit === undefined) continue;
    usedA.add(word);
    usedB.add(spareB.indexOf(hit));
  }

  let unmatchedA = spareA.filter((word) => !usedA.has(word)).length;
  let unmatchedB = spareB.filter((_, index) => !usedB.has(index)).length;
  const initialsA = a.length - spareA.length;
  const initialsB = b.length - spareB.length;

  // Each initial can stand for at most one unmatched word on the other side.
  unmatchedA = Math.max(0, unmatchedA - initialsB);
  unmatchedB = Math.max(0, unmatchedB - initialsA);

  return unmatchedA === 0 && unmatchedB === 0;
}

/* --- Persistent stores ---------------------------------------------------- */

const portalDir = path.join(config.dataDir, "portal");
const ticketsFile = path.join(portalDir, "tickets.ndjson");

function readJsonLines(filePath) {
  try {
    return fs
      .readFileSync(filePath, "utf8")
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function appendJsonLine(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(value)}\n`, { mode: 0o600 });
}

// The ticket log is append-only: resolving writes a fresh copy of the record.
// Collapse it by id on load so each ticket appears once, in its latest state.
const tickets = [];
{
  const latestById = new Map();
  for (const ticket of readJsonLines(ticketsFile)) {
    if (ticket && typeof ticket.id === "string") latestById.set(ticket.id, ticket);
  }
  tickets.push(...latestById.values());
}

let ticketSequence = tickets.reduce((highest, ticket) => {
  const match = typeof ticket.id === "string" ? ticket.id.match(/(\d+)$/) : null;
  return match ? Math.max(highest, Number(match[1])) : highest;
}, 0);

/**
 * Mirror a record into the database.
 *
 * Every persist* function below calls this. The local JSONL file under data/
 * is written first and unconditionally, and this is the mirror — not the other
 * way round.
 *
 * That ordering is deliberate. This process keeps every booking, ticket and
 * unit request in memory, and it rebuilds that memory from data/ on start. When
 * the database was written *instead* of the file, a restart with a database
 * configured lost all of them: the CMS still listed the requests (it reads the
 * database) but the website answered 404 to its own ids, so approving or
 * accepting a booking failed with "the website does not know that booking".
 * Writing the file first means a restart never loses a request, and the
 * database stays an exact mirror for the CMS.
 *
 * Writes here are fire-and-forget by design: a visitor's request must not fail
 * because the database blinked. A failure is logged loudly instead of being
 * swallowed, and the record is still on disk and in memory for this process.
 */
const mirrorWrites = new Map();

function mirrorMessageIdentity(message) {
  if (!message || typeof message !== "object") return String(message);
  return [message.at || "", message.from || "", message.text || ""].join("\u0000");
}

function mirrorToDatabase({ id, kind, desk, status = "new", payload = {}, note = "", preservePayloadKeys = [] }) {
  if (!db.dbEnabled() || !id) return;
  // A ticket can be updated by a visitor and by the CMS in quick succession.
  // Serialize its mirror writes so an older read cannot overwrite a newer draft.
  const previous = mirrorWrites.get(id) || Promise.resolve();
  const write = previous.catch(() => {}).then(async () => {
    let mirroredPayload = { ...payload };
    if (preservePayloadKeys.length && typeof db.getRequest === "function") {
      // Portal drafts are edited in the CMS while the website owns the ticket
      // transport. Read the current row before replacing its payload so a later
      // website write cannot silently erase those drafts or next-step metadata.
      const existing = await db.getRequest(id);
      if (existing && existing.payload && typeof existing.payload === "object") {
        for (const key of preservePayloadKeys) {
          const current = mirroredPayload[key];
          const saved = existing.payload[key];
          if (key === "messages" && Array.isArray(saved) && Array.isArray(current)) {
            // The website and CMS can each append a message. Merge by the stable
            // sender/time/text identity, retaining the latest delivery metadata.
            const merged = new Map(saved.map((message) => [mirrorMessageIdentity(message), message]));
            for (const message of current) {
              const identity = mirrorMessageIdentity(message);
              merged.set(identity, { ...(merged.get(identity) || {}), ...message });
            }
            mirroredPayload.messages = [...merged.values()];
          } else if ((current === undefined || current === null || current === "") && saved !== undefined) {
            mirroredPayload[key] = saved;
          }
        }
      }
    }
    return db.saveRequest({ id, kind, desk, status, payload: mirroredPayload, note });
  });
  mirrorWrites.set(id, write);
  const finished = () => {
    if (mirrorWrites.get(id) === write) mirrorWrites.delete(id);
  };
  write.then(() => {
    if (process.env.LOG_DB_WRITES === "1") console.log(`[db] wrote ${kind} ${id}`);
    finished();
  }, (error) => {
    console.error(`[db] Could not save ${kind} ${id}:`, error.message);
    finished();
  });
}

function persistTicket(ticket) {
  const index = tickets.findIndex((entry) => entry.id === ticket.id);
  if (index >= 0) tickets[index] = ticket;
  else tickets.push(ticket);

  // The append-only log is the record of truth for this process. It is written
  // whether or not a database is configured, so a restart can always rebuild
  // the tickets and the CMS can always find the request it is answering.
  appendJsonLine(ticketsFile, ticket);

  if (db.dbEnabled()) {
    mirrorToDatabase({
      id: ticket.id,
      kind: "portal-ticket",
      desk: "portal",
      // Mirror the ordinary request state, including a completed Portal ticket.
      status:
        ticket.status === "closed" || ticket.status === "resolved" || ticket.outcome === "resolved" || ticket.outcome === "done"
          ? "closed"
          : ticket.status === "in-progress" || ticket.outcome === "visit" || (ticket.messages && ticket.messages.length)
            ? "in-progress"
            : "new",
      payload: {
        student: ticket.student,
        issueId: ticket.issue && ticket.issue.id,
        issueLabel: ticket.issue && ticket.issue.label,
        description: ticket.description,
        outcome: ticket.outcome || null,
        messages: ticket.messages || [],
        drafts: ticket.drafts,
        nextStep: ticket.nextStep || undefined,
        nextStepAt: ticket.nextStepAt || undefined,
        nextStepBy: ticket.nextStepBy || undefined,
        resolvedAt: ticket.resolvedAt || undefined,
        summonedAt: ticket.summonedAt || undefined
      },
      note: ticket.note || "",
      preservePayloadKeys: ["messages", "drafts", "nextStep", "nextStepAt", "nextStepBy", "resolvedAt", "summonedAt"]
    });
  }
  return ticket;
}

/**
 * Is this reference already in use by a record we know about?
 *
 * The sequence counters are rebuilt from data/ at startup. Before the record
 * log was written unconditionally a restart reset them, so the next booking or
 * ticket took a number the CMS had already stored — two different requests
 * sharing one reference. Asking the database as well, once, keeps a reference
 * unique even when the local log and the database have drifted apart.
 */
async function referenceTaken(id) {
  if (tickets.some((entry) => entry.id === id)) return true;
  if (meetings.some((entry) => entry.id === id)) return true;
  if (unitRequests.some((entry) => entry.id === id)) return true;
  if (!db.dbEnabled()) return false;
  try {
    return Boolean(await db.getRequest(id));
  } catch {
    // A database that cannot be asked is not a reason to hand out a duplicate
    // reference; the local logs above have already been checked.
    return false;
  }
}

/** The next free ticket reference, checking both stores. */
async function nextUniqueTicketId() {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const id = nextTicketId();
    if (!(await referenceTaken(id))) return id;
  }
  // Practically unreachable; keeps a runaway loop from hanging the request.
  return `${nextTicketId()}-${nodeCrypto.randomBytes(2).toString("hex").toUpperCase()}`;
}

function nextTicketId() {
  ticketSequence += 1;
  return `ICT-P-${new Date().getFullYear()}-${String(ticketSequence).padStart(4, "0")}`;
}

function publicIssue(issue) {
  // Only the information needed to choose a kind of help is public.
  return {
    id: issue.id,
    label: issue.label,
    summary: issue.summary
  };
}

/* --- Student lookup ------------------------------------------------------- */

function findStudent(registrationNumber, name) {
  const key = normalizeRegistrationNumber(registrationNumber);
  if (!key) return { status: "missing" };

  const record = studentRecords.get(key);
  if (!record) return { status: "not-found" };

  const typed = nameTokens(name).sort().join(" ");
  const aliasMatches = (record.aliases || []).some((alias) => {
    const parts = nameTokens(alias);
    return parts.length >= 2 && parts.sort().join(" ") === typed;
  });
  if (!namesMatch(name, record.fullName) && !aliasMatches) return { status: "mismatch", student: record };
  return { status: "ok", student: record };
}

function siteOrigin(request) {
  if (config.publicSiteUrl) {
    try {
      const configured = new URL(config.publicSiteUrl);
      if (configured.protocol === "https:" || configured.protocol === "http:") return configured.origin;
    } catch { /* fall back to the request host */ }
  }
  const forwardedProto = String(request.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  const proto = forwardedProto || (request.socket && request.socket.encrypted ? "https" : "http");
  const host = requestHostname(request) || `localhost:${config.port}`;
  return `${proto}://${host}`;
}

/* --- Messages ------------------------------------------------------------- */

function portalTicketMessage(ticket) {
  const details = [
    ["Ticket", ticket.id],
    ["Student", ticket.student.fullName],
    ["Registration number", ticket.student.registrationNumber],
    ["Department", ticket.student.department],
    ["Level", ticket.student.level],
    ["Gender", ticket.student.gender],
    ["Phone number", ticket.student.phone],
    ["Email", ticket.student.email],
    ["Portal issue", ticket.issue.label],
    ["Problem description", ticket.description],
    ["Submitted", ticket.createdAt]
  ];

  const heading = `New portal request — ${ticket.issue.label}`;
  return {
    kind: "portal-ticket",
    subject: `${ticket.id} — ${ticket.issue.label} — ${ticket.student.fullName}`,
    replyTo: ticket.student.email,
    heading,
    details,
    text: renderText(heading, details),
    html: renderHtml(heading, details, new Date(ticket.createdAt).toUTCString())
  };
}

/* -------------------------------------------------------------------------- */
/* Innovation: meeting bookings                                              */
/* -------------------------------------------------------------------------- */
/*
 * A meeting is booked for one section (facility or outside), one date and one
 * hourly slot. The time ranges are the Center's working hours:
 *
 *   facility 10:00 – 16:00      outside 10:00 – 18:00
 *
 * Only one client can hold a given section + date + time. Bookings live on disk
 * (data/meetings.ndjson) so a refresh, a restart or a busy day never loses one.
 */

/*
 * Meetings run in four-hour blocks, so a slot is a sitting, not an hour:
 *   9am – 1pm   and   10am – 2pm
 * Accepting a booking reserves the room, the Zoom link and the time frame for
 * that date, and two bookings can never hold the same block on the same day.
 */
const MEETING_BLOCKS = {
  facility: {
    id: "facility",
    label: "Facility meeting",
    summary: "",
    // The Center's two bookable rooms. Each is reserved separately: two
    // meetings can run at the same time in different rooms, which one shared
    // "zoom room" flag could never express.
    venues: [
      { id: "conference", label: "Conference Room", note: "" },
      { id: "hall", label: "Hall", note: "" }
    ]
  },
  outside: {
    id: "outside",
    label: "Outside meeting",
    summary: "",
    // No venue to pick: the meeting is wherever the client is.
    venues: []
  }
};

/** Every bookable room id, so a venue can never be invented by a client. */
const VENUE_IDS = new Set(
  Object.values(MEETING_BLOCKS).flatMap((section) => (section.venues || []).map((venue) => venue.id))
);

/**
 * Which room a booking holds.
 *
 * A facility booking names one of the two rooms. An outside meeting holds the
 * pseudo-room "offsite", because the team and the Zoom account can still only
 * be in one place at a time — an outside visit legitimately blocks a room
 * booking at the same hour, and the old single-slot model could not see that.
 */
function venueOf(meeting) {
  if (meeting.meetingType === "outside") return "offsite";
  return meeting.venue || "conference";
}

/** The label for a booking's room, for messages and the CMS. */
function venueLabel(venueId) {
  for (const section of Object.values(MEETING_BLOCKS)) {
    const match = (section.venues || []).find((venue) => venue.id === venueId);
    if (match) return match.label;
  }
  return venueId === "offsite" ? "Outside location" : "Selected venue";
}

const meetingsFile = path.join(config.dataDir, "meetings.ndjson");

const meetings = [];
{
  const latestById = new Map();
  for (const meeting of readJsonLines(meetingsFile)) {
    if (meeting && typeof meeting.id === "string") latestById.set(meeting.id, meeting);
  }
  meetings.push(...latestById.values());
}

let meetingSequence = meetings.reduce((highest, meeting) => {
  const match = typeof meeting.id === "string" ? meeting.id.match(/(\d+)$/) : null;
  return match ? Math.max(highest, Number(match[1])) : highest;
}, 0);

function nextMeetingId() {
  meetingSequence += 1;
  return `ICT-M-${new Date().getFullYear()}-${String(meetingSequence).padStart(4, "0")}`;
}

/** The next free booking reference, checking both stores. */
async function nextUniqueMeetingId() {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const id = nextMeetingId();
    if (!(await referenceTaken(id))) return id;
  }
  return `${nextMeetingId()}-${nodeCrypto.randomBytes(2).toString("hex").toUpperCase()}`;
}

function persistMeeting(meeting) {
  const index = meetings.findIndex((entry) => entry.id === meeting.id);
  if (index >= 0) meetings[index] = meeting;
  else meetings.push(meeting);

  // Written to disk whether or not a database is configured: this is the copy
  // the website reads back to hold the slot and to answer the CMS. Skipping it
  // meant a restart lost every booking (see mirrorToDatabase).
  appendJsonLine(meetingsFile, meeting);

  if (db.dbEnabled()) {
    const summary = meetingSummary(meeting);
    mirrorToDatabase({
      id: meeting.id,
      kind: "meeting-booking",
      desk: "innovation",
      // The CMS shows these states directly, so each step of the chain is
      // visible: new -> approved -> accepted -> sent, or declined.
      // The CMS never infers Zoom or email outcomes; the payload carries what
      // this process actually did.
      status:
        meeting.status === "sent"
          ? "sent"
          : meeting.status === "accepted"
            ? "accepted"
            : meeting.status === "approved"
              ? "approved"
              : meeting.status === "declined"
                ? "declined"
                : "new",
      payload: {
        fullName: meeting.name,
        email: meeting.email,
        phone: meeting.phone,
        gender: meeting.gender,
        department: meeting.department,
        meetingType: meeting.meetingType,
        meetingTypeLabel: summary.meetingTypeLabel,
        venue: summary.venue,
        venueLabel: summary.venueLabel,
        // The programme, day by day, and each day's own Zoom room. The CMS reads
        // this copy rather than calling back, so a booking that runs for a week
        // must carry all seven days or the officer sees only the first.
        days: summary.days,
        dayCount: summary.dayCount,
        date: meeting.date,
        time: meeting.time,
        endTime: meeting.endTime || "",
        timeLabel: summary.timeLabel,
        title: summary.title,
        dateLabel: longDate(meeting.date),
        durationLabel: lengthLabel(summary.durationMinutes),
        location: meeting.location || "",
        description: meeting.description,
        zoomRoom: meeting.zoomRoom,
        zoomJoinUrl: meeting.zoomJoinUrl || null,
        // The host's own link belongs to the officer, never the client.
        zoomStartUrl: meeting.zoomMeeting ? meeting.zoomMeeting.startUrl || null : null,
        zoomHostEmail: meeting.zoomMeeting ? meeting.zoomMeeting.hostEmail || null : null,
        zoomExpectedHost: config.zoomAccount,
        zoomMeetingId: meeting.zoomMeeting ? meeting.zoomMeeting.id : null,
        zoomUncancelled: meeting.zoomUncancelled || null,
        zoomStatus: summary.zoomStatus,
        zoomError: summary.zoomError || "",
        zoomPassword: summary.zoomPassword || "",
        decision: meeting.status,
        decidedBy: meeting.decidedBy || "",
        decidedAt: meeting.decidedAt || "",
        approvedBy: meeting.approvedBy || "",
        approvedAt: meeting.approvedAt || "",
        acceptedBy: meeting.acceptedBy || "",
        acceptedAt: meeting.acceptedAt || "",
        sentBy: meeting.sentBy || "",
        sentAt: meeting.sentAt || ""
      },
      note: meeting.note || ""
    });
  }
  return meeting;
}

/** "Thursday, 20 November 2026" for a YYYY-MM-DD string. */
function longDate(dateString) {
  const date = new Date(`${dateString}T12:00:00Z`);
  if (Number.isNaN(date.getTime())) return String(dateString || "");
  return date.toLocaleDateString("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC"
  });
}

/** Today's date at the Center, as YYYY-MM-DD. */
function centerToday() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Lagos",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
}

function addDays(dateString, days) {
  const date = new Date(`${dateString}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function isValidDateString(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ""))) return false;
  const date = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** Turn a 24-hour clock value into "9am", "1pm". */
function clockLabel(hour) {
  const suffix = hour >= 12 ? "pm" : "am";
  const twelve = hour % 12 === 0 ? 12 : hour % 12;
  return `${twelve}${suffix}`;
}

/**
 * Turn minutes-after-midnight into "10:00 AM", the way a calendar writes it.
 *
 * The old label was built from an hour number alone ("10am"), which is fine for
 * a whole-hour block and useless for a client's own time frame, which may start
 * at 10:30 or end at 1:15.
 */
/** Minutes after midnight back into the "HH:MM" a time field posts. */
function clockLabel24(minutes) {
  const total = ((Number(minutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

function clockTimeLabel(minutes) {
  const total = ((Number(minutes) % 1440) + 1440) % 1440;
  const hour24 = Math.floor(total / 60);
  const minute = total % 60;
  const suffix = hour24 >= 12 ? "PM" : "AM";
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${hour12}:${String(minute).padStart(2, "0")} ${suffix}`;
}

/** "10:00 AM – 1:00 PM" for a start and end in minutes after midnight. */
function rangeLabel(startMinutes, endMinutes) {
  return `${clockTimeLabel(startMinutes)} – ${clockTimeLabel(endMinutes)}`;
}

/*
 * ── The client's own time frame ─────────────────────────────────────────────
 *
 * The Center used to offer two fixed four-hour slots ("9am – 1pm", "10am –
 * 2pm"). A real request often needs something else — a 10am–1pm lecture, a
 * half-hour call — so the visitor now types the frame they want and the server
 * keeps it as a start and an end in minutes after midnight. Everything else
 * (the clash check, the Zoom meeting, the emails) is driven from those two
 * numbers, so a slot is a real interval rather than a label.
 *
 * Booking.time is still written as "HH:MM" (the start) so older records and the
 * confirmation page keep working; the end lives in booking.endTime and the two
 * together are the block that is held.
 */

/** The opening hours a meeting may sit inside. */
const BOOKING_OPENS_MINUTES = 8 * 60; // 08:00
const BOOKING_CLOSES_MINUTES = 18 * 60; // 18:00
const BOOKING_MIN_MINUTES = 15;
// The longest frame is simply "the rest of the working day": 08:00 to 18:00.
// There is deliberately no shorter ceiling — see validateMeetingBooking.

/** "10:00" or "10:00 AM" or "10" → minutes after midnight, or null. */
function parseClockTime(value) {
  const text = String(value || "").trim().toLowerCase();
  const match = text.match(/^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?$/);
  if (!match) return null;

  let hour = Number(match[1]);
  const minute = Number(match[2] || 0);
  const suffix = match[3];

  if (minute > 59) return null;
  if (suffix) {
    if (hour < 1 || hour > 12) return null;
    if (hour === 12) hour = 0;
    if (suffix === "pm") hour += 12;
  } else if (hour > 23) {
    return null;
  }

  return hour * 60 + minute;
}

/** The stored start/end of a booking, as minutes after midnight. */
function bookingMinutes(meeting) {
  const start = parseClockTime(meeting.time);
  const end = parseClockTime(meeting.endTime);
  if (start === null) return null;
  // A record written before time frames existed has only a start; it keeps the
  // four-hour block it was booked as.
  return { start, end: end === null ? start + 4 * 60 : end };
}

/** "3 hours", "1 hour 30 minutes", "45 minutes" — for a person, not a form. */
function lengthLabel(minutes) {
  const total = Math.max(0, Math.round(Number(minutes) || 0));
  const hours = Math.floor(total / 60);
  const rest = total % 60;
  return [
    hours ? `${hours} hour${hours === 1 ? "" : "s"}` : "",
    rest ? `${rest} minute${rest === 1 ? "" : "s"}` : ""
  ]
    .filter(Boolean)
    .join(" ");
}

/** The start and end labels a booking displays. */
function bookingRangeLabel(meeting) {
  const minutes = bookingMinutes(meeting);
  if (!minutes) return String(meeting.time || "");
  return rangeLabel(minutes.start, minutes.end);
}

/** Bookings that still hold their slot. Declined or cancelled ones release it. */
function activeMeetings() {
  // "sent" is an accepted booking whose link has gone out — the client is
  // coming, so the block is still theirs. Leaving it out of this list made a
  // confirmed meeting read as free: the calendar offered the same four hours
  // again, and a second client could be accepted into the same Zoom room.
  return meetings.filter(
    (meeting) =>
      meeting.status === "pending" || meeting.status === "approved" || meeting.status === "accepted" || meeting.status === "sent"
  );
}


/*
 * The Zoom room holds one meeting at a time, so a block accepted on either
 * section closes that same block everywhere — the room is the shared resource.
 */
/**
 * Is the room already held during [start, end) on that date?
 *
 * Two frames clash when they overlap at all — not only when they are identical,
 * which is all the old code compared. A 10am–1pm booking and a 12pm–2pm booking
 * cannot both have the room, and the old equality check would have allowed it.
 * Half-open intervals, so 10am–11am and 11am–12pm sit side by side.
 */
function zoomRoomBusy(date, startMinutes, endMinutes, ignoreId = null, venue = "conference") {
  return activeMeetings().some((meeting) => {
    if (meeting.id === ignoreId) return false;
    // Two rooms, so a clash only exists in the same room. An outside visit is
    // its own "room": the team can only be in one place at a time.
    if (venueOf(meeting) !== venue) return false;
    // A programme holds every day it runs, not just its first. Reading only
    // `meeting.date` would leave days two, three and four looking free.
    return meetingDays(meeting).some((day) => {
      if (day.date !== date) return false;
      if (day.startMinutes === null || day.endMinutes === null) return false;
      return startMinutes < day.endMinutes && day.startMinutes < endMinutes;
    });
  });
}

/**
 * The shapes a day can take, for the calendar and the time picker.
 *
 * `busy` lists the frames that are already held so the page can show them, and
 * `free` is how many hours are still open. A day is "full" only when nothing
 * inside the opening hours is left.
 */
function meetingAvailability(meetingType, fromDate, dayCount, venue = "") {
  const section = MEETING_BLOCKS[meetingType] || MEETING_BLOCKS.facility;
  // Which room the calendar is showing. A facility booking always names one;
  // an outside meeting has no rooms and uses its own pseudo-room.
  const chosenVenue = section.venues.length
    ? section.venues.some((entry) => entry.id === venue)
      ? venue
      : section.venues[0].id
    : "offsite";

  const days = [];
  for (let offset = 0; offset < dayCount; offset += 1) {
    const date = addDays(fromDate, offset);

    // One entry per held frame on this date, from every booking that covers it —
    // a three-day programme marks three days, not just the first.
    const busy = activeMeetings()
      .filter((meeting) => venueOf(meeting) === chosenVenue)
      .flatMap((meeting) =>
        meetingDays(meeting)
          .filter((day) => day.date === date && day.startMinutes !== null && day.endMinutes !== null)
          .map((day) => ({
            id: meeting.id,
            start: day.startMinutes,
            end: day.endMinutes,
            label: rangeLabel(day.startMinutes, day.endMinutes)
          }))
      )
      .sort((a, b) => a.start - b.start);

    // Free time inside opening hours, in minutes.
    let freeMinutes = BOOKING_CLOSES_MINUTES - BOOKING_OPENS_MINUTES;
    for (const entry of busy) {
      freeMinutes -= Math.max(0, Math.min(entry.end, BOOKING_CLOSES_MINUTES) - Math.max(entry.start, BOOKING_OPENS_MINUTES));
    }
    freeMinutes = Math.max(0, freeMinutes);

    days.push({
      date,
      weekday: new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", timeZone: "UTC" }),
      bus: busy,
      freeMinutes,
      freeHours: Math.round((freeMinutes / 60) * 10) / 10,
      full: freeMinutes < BOOKING_MIN_MINUTES
    });
  }

  return {
    section: {
      id: section.id,
      label: section.label,
      summary: section.summary,
      venues: section.venues,
      venue: chosenVenue,
      venueLabel: venueLabel(chosenVenue),
      room: venueLabel(chosenVenue),
      opens: String(BOOKING_OPENS_MINUTES / 60).padStart(2, "0") + ":00",
      closes: String(BOOKING_CLOSES_MINUTES / 60).padStart(2, "0") + ":00",
      opensLabel: clockTimeLabel(BOOKING_OPENS_MINUTES),
      closesLabel: clockTimeLabel(BOOKING_CLOSES_MINUTES),
      minMinutes: BOOKING_MIN_MINUTES,
      // The cap is the closing time, not a fixed number of hours.
      maxMinutes: BOOKING_CLOSES_MINUTES - BOOKING_OPENS_MINUTES,
      minLabel: `${BOOKING_MIN_MINUTES} minutes`,
      maxLabel: `${(BOOKING_CLOSES_MINUTES - BOOKING_OPENS_MINUTES) / 60} hours`
    },
    from: fromDate,
    today: centerToday(),
    days
  };
}

/**
 * Every day a booking covers, in one shape.
 *
 * A booking made before multiple days existed has no `days` list; it is one
 * booking on `date` at its own frame. Reading it through this function means
 * nothing downstream has to know which kind it is looking at.
 */
function meetingDays(meeting) {
  if (Array.isArray(meeting.days) && meeting.days.length) {
    return meeting.days.map((day) => ({
      date: day.date,
      startMinutes: day.startMinutes,
      endMinutes: day.endMinutes,
      time: day.time,
      endTime: day.endTime,
      zoom: day.zoom || null
    }));
  }
  const minutes = bookingMinutes(meeting) || { start: 9 * 60, end: 13 * 60 };
  return [{
    date: meeting.date,
    startMinutes: minutes.start,
    endMinutes: minutes.end,
    time: meeting.time,
    endTime: meeting.endTime || "",
    zoom: null
  }];
}

function dayHasZoom(day) {
  return Boolean(day && day.zoom && day.zoom.meetingId && day.zoom.joinUrl);
}

function bookingZoomReady(meeting) {
  const headline = Boolean(meeting.zoomMeeting && meeting.zoomMeeting.id && (meeting.zoomJoinUrl || meeting.zoomLink));
  if (Array.isArray(meeting.days) && meeting.days.length) {
    const only = meeting.days[0];
    if (meeting.days.length === 1 && headline && !(only.zoom && (only.zoom.meetingId || only.zoom.joinUrl))) return true;
    return meeting.days.every(dayHasZoom);
  }
  return headline;
}

function meetingSummary(meeting) {
  const section = MEETING_BLOCKS[meeting.meetingType] || MEETING_BLOCKS.facility;
  return {
    id: meeting.id,
    status: meeting.status,
    createdAt: meeting.createdAt,
    decidedAt: meeting.decidedAt || null,
    meetingType: meeting.meetingType,
    meetingTypeLabel: section.label,
    sectionLabel: section.label,
    date: meeting.date,
    dateLabel: longDate(meeting.date),
    time: meeting.time,
    endTime: meeting.endTime || "",
    title: meetingTitle(meeting),
    timeLabel: bookingRangeLabel(meeting),
    startLabel: clockTimeLabel(bookingMinutes(meeting) ? bookingMinutes(meeting).start : 0),
    endLabel: clockTimeLabel(bookingMinutes(meeting) ? bookingMinutes(meeting).end : 0),
    durationMinutes: bookingMinutes(meeting)
      ? bookingMinutes(meeting).end - bookingMinutes(meeting).start
      : 4 * 60,
    durationHours: bookingMinutes(meeting)
      ? Math.round(((bookingMinutes(meeting).end - bookingMinutes(meeting).start) / 60) * 10) / 10
      : 4,
    venue: meeting.venue || (meeting.meetingType === "outside" ? "offsite" : "conference"),
    venueLabel: venueLabel(venueOf(meeting)),
    room: meeting.room || venueLabel(venueOf(meeting)),
    zoomRoom: meeting.zoomRoom || venueLabel(venueOf(meeting)),
    zoomAccount: meeting.zoomAccount || config.zoomAccount,
    // Which mailbox actually owns the Zoom room, when one was created.
    zoomHostEmail: (meeting.zoomMeeting && meeting.zoomMeeting.hostEmail) || "",
    zoomLink: meeting.zoomJoinUrl || meeting.zoomLink || "",
    zoomUncancelled: meeting.zoomUncancelled || null,
    zoomReservedAt: meeting.zoomReservedAt || null,
    // "created" once Zoom holds a real meeting; "recorded" when the booking is
    // held but Zoom has not been called (no credentials, or an API failure).
    // "cancelled" is set when an accepted booking is released and Zoom really
    // removed the meeting, which is not the same as never having one.
    //
    // "cancellation-failed" is the case that must never be disguised: the
    // booking was released, Zoom refused to delete, and the room is still open.
    // Reported as "cancelled" it would tell everyone the meeting is off while a
    // client holds a working link to it.
    zoomStatus: meeting.zoomUncancelled && !meeting.zoomCancelled
      ? "cancellation-failed"
      : meeting.zoomCancelled
        ? "cancelled"
        : bookingZoomReady(meeting)
          ? "created"
          : Array.isArray(meeting.days) && meeting.days.some(dayHasZoom)
            ? "partial"
            : meeting.zoomReservedAt
              ? "recorded"
              : "none",
    zoomMeetingId: (meeting.zoomMeeting && meeting.zoomMeeting.id) || "",
    zoomStartUrl: (meeting.zoomMeeting && meeting.zoomMeeting.startUrl) || "",
    zoomPassword: (meeting.zoomMeeting && meeting.zoomMeeting.password) || "",
    zoomCreatedAt: (meeting.zoomMeeting && meeting.zoomMeeting.createdAt) || null,
    zoomError: meeting.zoomError || "",
    // The programme, day by day. Each entry carries its own frame and its own
    // Zoom room, so a four-day booking shows four links rather than one.
    days: meetingDays(meeting).map((day) => ({
      date: day.date,
      dateLabel: longDate(day.date),
      time: day.time,
      endTime: day.endTime,
      timeLabel: `${clockTimeLabel(day.startMinutes)} – ${clockTimeLabel(day.endMinutes)}`,
      zoomMeetingId: (day.zoom && day.zoom.meetingId) || "",
      zoomJoinUrl: (day.zoom && day.zoom.joinUrl) || "",
      zoomStartUrl: (day.zoom && day.zoom.startUrl) || "",
      zoomPassword: (day.zoom && day.zoom.password) || "",
      zoomStartTime: (day.zoom && day.zoom.startTime) || "",
      zoomDurationMinutes: (day.zoom && day.zoom.durationMinutes) || 0,
      zoomError: (day.zoom && (day.zoom.cancellationError || day.zoom.error)) || ""
    })),
    dayCount: meetingDays(meeting).length,
    name: meeting.name,
    gender: meeting.gender,
    phone: meeting.phone,
    email: meeting.email,
    department: meeting.department,
    location: meeting.location || "",
    description: meeting.description,
    note: meeting.note || "",
    emailedAt: meeting.emailedAt || null
  };
}

/**
 * The frame a request is asking for, from either shape the page may send:
 * `time` + `endTime`, or one range string in `time`.
 *
 * Returns { start, end } in minutes after midnight, or nulls when it cannot be
 * read. Validation and creation both call this, so what was checked is exactly
 * what gets stored — the old code validated one string and saved another.
 */
function bookingFrame(value) {
  const direct = parseClockTime(value.time);
  if (direct !== null) {
    const end = parseClockTime(value.endTime);
    return { start: direct, end: end === null ? direct + 4 * 60 : end };
  }

  const range = String(value.time || "").match(/^(.+?)\s*(?:-|–|to)\s*(.+)$/i);
  if (range) {
    return { start: parseClockTime(range[1]), end: parseClockTime(range[2]) };
  }

  return { start: null, end: null };
}

/**
 * The days a request covers, each with its own minutes.
 *
 * A booking used to be one date; a programme that runs for a week is the same
 * kind of thing repeated, so `days` carries the list. A request that names no
 * `days` is a one-day booking and keeps using `date`/`time`/`endTime`, which is
 * what every older page posts and what every stored booking holds.
 */
function requestedDays(value, fallbackFrame) {
  const raw = Array.isArray(value.days) ? value.days : [];

  if (!raw.length) {
    return [{ date: value.date, start: fallbackFrame.start, end: fallbackFrame.end }];
  }

  const days = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") return null;
    const date = String(entry.date || "").trim();
    if (!isValidDateString(date)) return null;
    const start = parseClockTime(entry.time);
    const end = parseClockTime(entry.endTime);
    days.push({ date, start, end });
  }

  // Sorted and de-duplicated: the same day twice is one day.
  const seen = new Set();
  return days
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    .filter((day) => {
      if (seen.has(day.date)) return false;
      seen.add(day.date);
      return true;
    });
}

function validateMeetingBooking(payload) {
  const value = normalizePayload(payload);

  // Name the field that is actually missing. The old message said "including
  // the date and time" for every failure, so a visitor who left the gender
  // unselected was told to check their date — and had no way to find the fault.
  const FIELD_NAMES = {
    name: "your full name",
    gender: "your gender",
    phone: "your phone number",
    email: "your email address",
    department: "your department",
    description: "a short description of the meeting",
    meetingType: "where the meeting will hold",
    date: "the date",
    time: "the time"
  };
  const required = Object.keys(FIELD_NAMES);
  for (const key of required) {
    if (typeof value[key] !== "string" || !value[key].trim()) {
      return `Please provide ${FIELD_NAMES[key]}.`;
    }
  }

  if (!isEmailAddress(value.email)) return "Please enter a valid email address.";
  if (!isPhoneNumber(value.phone)) return "Please enter a valid phone number.";
  if (!GENDER_OPTIONS.includes(value.gender)) return "Choose a valid gender option.";

  const section = MEETING_BLOCKS[value.meetingType];
  if (!section) return "Choose a valid meeting type.";

  // A room booking must name the room. The calendar, the clash check and the
  // CMS are all per room, so "somewhere in the building" is not enough.
  if (section.venues.length) {
    const venue = typeof value.venue === "string" ? value.venue.trim() : "";
    if (!venue) return "Select a venue from the list.";
    if (!section.venues.some((entry) => entry.id === venue)) {
      return "Select one of the listed venues.";
    }
  }

  if (!isValidDateString(value.date)) return "Choose a valid date from the calendar.";

  // The visitor types the frame they want. Accept "10:00", "10:00 AM" and, when
  // the page sends it, "10:00 AM – 1:00 PM" as a single string.
  const typed = bookingFrame(value);
  if (typed.start === null) {
    return "Enter the time the meeting should start, for example 10:00 AM.";
  }
  if (typed.end === null) {
    return "Enter the time the meeting should end, for example 1:00 PM.";
  }

  /*
   * Every day the request covers, checked one by one.
   *
   * A programme that runs for four days is four dates with their own frames. A
   * one-day booking is the same list with one entry, so there is one set of
   * rules rather than a special case that rots.
   */
  const days = requestedDays(value, typed);
  if (!days) return "One of the chosen days is not a valid date.";

  const today = centerToday();
  for (const day of days) {
    const when = days.length > 1 ? ` on ${longDate(day.date)}` : "";
    if (day.date < today) return `That date has already passed. Choose another day.`;
    if (day.date > addDays(today, 120)) return "Bookings open 120 days ahead. Choose an earlier date.";

    if (day.start === null) return `Enter the time the meeting should start${when}.`;
    if (day.end === null) return `Enter the time the meeting should end${when}.`;
    if (day.end <= day.start) return `The end time has to be after the start time${when}.`;
    if (day.end - day.start < BOOKING_MIN_MINUTES) {
      return `A meeting has to be at least ${BOOKING_MIN_MINUTES} minutes long${when}.`;
    }
    // There is no upper limit on length. A long meeting is a legitimate booking
    // — more so for a visit outside the Centre than for a room — and the
    // opening hours below are the real wall.
    if (day.start < BOOKING_OPENS_MINUTES || day.end > BOOKING_CLOSES_MINUTES) {
      return `Meetings run between ${clockTimeLabel(BOOKING_OPENS_MINUTES)} and ${clockTimeLabel(
        BOOKING_CLOSES_MINUTES
      )}${when}. Choose a frame inside those hours.`;
    }
  }

  if (value.meetingType === "outside" && (typeof value.location !== "string" || !value.location.trim())) {
    return "Please provide the meeting location.";
  }

  const limits = { name: 120, phone: 30, email: 120, department: 120, description: 3000, location: 240 };
  for (const [key, maxLength] of Object.entries(limits)) {
    if (value[key] === undefined || value[key] === null) continue;
    if (typeof value[key] !== "string" || value[key].length > maxLength) {
      return "One or more fields are invalid or exceed the allowed length.";
    }
  }

  if (hasControlCharacters(value)) return "One or more fields contain characters that are not allowed.";
  return null;
}

/**
 * The link email: the meeting exists on Zoom and the officer has pressed Send.
 *
 * This is the only message that carries a join link, and it goes out only when
 * a person decides it should. `note` is whatever the officer typed beside the
 * Send button, so they can add instructions without editing code.
 */
function meetingLinkMessage(meeting, note = "") {
  const summary = meetingSummary(meeting);
  const firstName = String(meeting.name).split(/\s+/)[0] || "there";
  const when = `${longDate(meeting.date)} at ${summary.timeLabel} (WAT)`;

  const rows = [
    ["Reference", meeting.id],
    ["Section", summary.meetingTypeLabel],
    ["Date", longDate(meeting.date)],
    ["Time", `${summary.timeLabel} (${lengthLabel(summary.durationMinutes)})`],
    ["Room", summary.zoomRoom],
    ...(meeting.location ? [["Location", meeting.location]] : []),
    ["Join link", summary.zoomLink],
    ...(summary.zoomPassword ? [["Passcode", summary.zoomPassword]] : []),
    ...(summary.zoomMeetingId ? [["Zoom meeting ID", summary.zoomMeetingId]] : []),
    ...(note ? [["Message from the team", note]] : [])
  ];

  const daySchedule = Array.isArray(summary.days) ? summary.days : [];
  const multiDay = daySchedule.length > 1;
  const daySpan = daySchedule.length
    ? `${daySchedule[0].dateLabel} to ${daySchedule[daySchedule.length - 1].dateLabel}`
    : "";
  // On a programme, the links live in the day list. Printing day one's link
  // again as "Join link" reads as if it covers the whole week.
  // The link and passcode are already spelled out above, so repeating them in
  // the rows prints the same link twice. On a programme the Date and Time rows
  // describe the first day only, and say so.
  const headlineRows = rows
    .filter(([label]) => label !== "Join link" && label !== "Passcode")
    .map(([label, value]) => {
      if (!multiDay) return [label, value];
      if (label === "Date") return ["First day", value];
      if (label === "Time") return ["First day time", value];
      return [label, value];
    });
  // A programme lists its days. A single sitting lists its one room, so the
  // line "Here is the Zoom room:" is followed by the room and not by nothing.
  const dayLines = multiDay
    ? daySchedule.flatMap((day) => [
        `${day.dateLabel} · ${day.timeLabel}`,
        ...(day.zoomJoinUrl ? [`  ${day.zoomJoinUrl}`] : ["  (link to follow)"]),
        ...(day.zoomPassword ? [`  Passcode: ${day.zoomPassword}`] : []),
        ""
      ])
    : [
        ...(summary.zoomLink ? [summary.zoomLink] : []),
        ...(summary.zoomPassword ? [`Passcode: ${summary.zoomPassword}`] : []),
        ""
      ];

  const text = [
    `Hello ${firstName},`,
    "",
    multiDay
      ? `Your programme with the ICT Innovation Center is confirmed for ${daySchedule.length} days, ${daySpan}. Each day keeps its own hours and its own Zoom room.`
      : `Your meeting with the ICT Innovation Center is confirmed for ${when}.`,
    "",
    // Name the address the mail went to: when a message reached the wrong
    // mailbox, "who was this for?" was the first question asked of it.
    ...(meeting.email ? [`This message is for ${meeting.email}. If it is not yours, please ignore it.`, ""] : []),
    // A one-day booking reads as one room. A programme reads as its days, each
    // with the room that belongs to it — a single link would be wrong for every
    // day after the first.
    ...(multiDay ? ["Here are the Zoom rooms, one for each day:"] : ["Here is the Zoom room:"]),
    "",
    ...dayLines,
    "",
    ...headlineRows.map(([label, value]) => `${label}: ${value}`),
    "",
    "Please join five minutes before the start time.",
    // Nothing about money. Whether a booking costs anything, and how it is
    // settled, is the unit's conversation with the client — not something the
    // website announces in an automated email.
    "",
    "ICT Innovation Center",
    "University of Nigeria, Nsukka",
    ...(config.mailFromEmail ? [config.mailFromEmail] : [])
  ].join("\n");

  const html = `<div style="font:400 14px/1.7 Arial,sans-serif;color:#111;max-width:600px;">
    <p>Hello ${escapeHtml(firstName)},</p>
    <p><strong>${multiDay
      ? `Your programme with the ICT Innovation Center is confirmed for ${daySchedule.length} days, beginning ${escapeHtml(when)}.`
      : `Your meeting with the ICT Innovation Center is confirmed for ${escapeHtml(when)}.`}</strong></p>
    ${meeting.email ? `<p style="color:#555;font-size:13px;">This message is for ${escapeHtml(meeting.email)}. If it is not yours, please ignore it.</p>` : ""}
    ${multiDay
      ? `<table role="presentation" cellpadding="0" cellspacing="0" style="font:400 13px/1.8 Arial,sans-serif;color:#222;border-collapse:collapse;">
          ${daySchedule
            .map(
              (day) => `<tr>
                <td style="padding:8px 14px 8px 0;border-top:1px solid #e5e2da;vertical-align:top;"><strong>${escapeHtml(day.dateLabel)}</strong><br><span style="color:#555;">${escapeHtml(day.timeLabel)}</span></td>
                <td style="padding:8px 0;border-top:1px solid #e5e2da;vertical-align:top;">${
                  day.zoomJoinUrl
                    ? `<a href="${escapeHtml(day.zoomJoinUrl)}">Join</a>${day.zoomPassword ? `<br><span style="color:#555;font-size:12px;">Passcode ${escapeHtml(day.zoomPassword)}</span>` : ""}`
                    : `<span style="color:#555;">Link to follow</span>`
                }</td>
              </tr>`
            )
            .join("")}
        </table>`
      : `${summary.zoomLink ? `<p style="font-size:16px;"><a href="${escapeHtml(summary.zoomLink)}">Join the Zoom meeting</a></p><p style="color:#555;font-size:13px;">${escapeHtml(summary.zoomLink)}</p>` : ""}
    ${summary.zoomPassword ? `<p>Passcode: <strong>${escapeHtml(summary.zoomPassword)}</strong></p>` : ""}`}
    <table role="presentation" cellpadding="0" cellspacing="0" style="font:400 13px/1.8 Arial,sans-serif;color:#222;">
      ${rows
        .filter(([label]) => label !== "Join link" && label !== "Passcode")
        .map(([label, value]) => `<tr><td style="padding-right:14px;color:#555;">${escapeHtml(String(label))}</td><td>${escapeHtml(String(value))}</td></tr>`)
        .join("")}
    </table>
    <p>Please join five minutes before the start time.</p>
    <p style="color:#555;">ICT Innovation Center<br>University of Nigeria, Nsukka</p>
  </div>`;

  return {
    kind: "meeting-link",
    subject: `Your Zoom link — ${longDate(meeting.date)} — ${meeting.id}`,
    replyTo: config.innovationEmail,
    heading: "Your Zoom room is ready",
    // The body already carries the room, the reference and every day's link.
    // Repeating them as a detail table printed the schedule twice, and on a
    // programme the second copy listed only day one's link.
    details: [],
    text,
    html,
    // Given to EmailJS so a designed template can use them by name.
    variables: {
      meeting_id: meeting.id,
      meeting_date: longDate(meeting.date),
      meeting_time: summary.timeLabel,
      zoom_link: summary.zoomLink || "",
      zoom_passcode: summary.zoomPassword || "",
      zoom_meeting_id: summary.zoomMeetingId || "",
      room: summary.zoomRoom || "",
      section: summary.meetingTypeLabel || "",
      client_name: meeting.name || "",
      officer_note: note || ""
    }
  };
}

function meetingDecisionMessage(meeting, action, note) {
  const summary = meetingSummary(meeting);
  const firstName = String(meeting.name).split(" ")[0];
  const accepted = action === "accepted";
  const when = `${longDate(meeting.date)} at ${summary.timeLabel} (WAT)`;

  const lines = [
    `Hello ${firstName},`,
    "",
    accepted
      ? `Your meeting request has been accepted. We will see you on ${when}.`
      : "We are sorry, but we cannot host this meeting on the date you chose.",
    "",
    `Reference: ${meeting.id}`,
    `Section: ${summary.meetingTypeLabel}`,
    ...(meeting.location ? [`Location: ${meeting.location}`] : []),
    ...(accepted
      ? [
          `Time frame: ${summary.timeLabel} (${lengthLabel(summary.durationMinutes)})`,
          `Room: ${summary.zoomRoom}`,
          `Zoom account: ${summary.zoomAccount}`,
          ...(summary.zoomMeetingId ? [`Zoom meeting ID: ${summary.zoomMeetingId}`] : []),
          ...(summary.zoomPassword ? [`Zoom passcode: ${summary.zoomPassword}`] : []),
          ...(summary.zoomLink ? [`Join link: ${summary.zoomLink}`] : []),
          "The Zoom room is reserved for your block; join five minutes before the start."
        ]
      : []),
    ...(note ? [`Message from the team: ${note}`] : []),
    "",
    accepted ? "" : "You are welcome to send another request for a different date.",
    "",
    "ICT Innovation Center",
    "University of Nigeria, Nsukka"
  ];

  const text = lines.join("\n");
  const html = `<div style="font:400 14px/1.7 Arial,sans-serif;color:#111;max-width:600px;">
    <p>Hello ${escapeHtml(firstName)},</p>
    <p><strong>${
      accepted
        ? `Your meeting request has been accepted for ${escapeHtml(when)}.`
        : "We are sorry, but we cannot host this meeting on the date you chose."
    }</strong></p>
    <table role="presentation" cellpadding="0" cellspacing="0" style="font:400 13px/1.8 Arial,sans-serif;color:#222;">
      <tr><td style="padding-right:14px;color:#555;">Reference</td><td>${escapeHtml(meeting.id)}</td></tr>
      <tr><td style="padding-right:14px;color:#555;">Section</td><td>${escapeHtml(summary.meetingTypeLabel)}</td></tr>
      ${meeting.location ? `<tr><td style="padding-right:14px;color:#555;">Location</td><td>${escapeHtml(meeting.location)}</td></tr>` : ""}
      ${accepted ? `<tr><td style="padding-right:14px;color:#555;">Time frame</td><td>${escapeHtml(summary.timeLabel)} (${escapeHtml(lengthLabel(summary.durationMinutes))})</td></tr>` : ""}
      ${accepted ? `<tr><td style="padding-right:14px;color:#555;">Zoom room</td><td>${escapeHtml(summary.zoomRoom)} · ${escapeHtml(summary.zoomAccount)}</td></tr>` : ""}
      ${accepted && summary.zoomMeetingId ? `<tr><td style="padding-right:14px;color:#555;">Zoom meeting ID</td><td>${escapeHtml(summary.zoomMeetingId)}${summary.zoomPassword ? ` · passcode ${escapeHtml(summary.zoomPassword)}` : ""}</td></tr>` : ""}
      ${accepted && summary.zoomLink ? `<tr><td style="padding-right:14px;color:#555;">Join link</td><td><a href="${escapeHtml(summary.zoomLink)}">${escapeHtml(summary.zoomLink)}</a></td></tr>` : ""}
      ${note ? `<tr><td style="padding-right:14px;color:#555;">Message</td><td>${escapeHtml(note)}</td></tr>` : ""}
    </table>
    ${accepted ? "" : `<p>You are welcome to send another request for a different date.</p>`}
    <p style="color:#555;">ICT Innovation Center<br>University of Nigeria, Nsukka</p>
  </div>`;

  return {
    kind: accepted ? "meeting-accepted" : "meeting-declined",
    subject: accepted
      ? `Your meeting is confirmed — ${longDate(meeting.date)} — ${meeting.id}`
      : `Meeting request declined — ${meeting.id}`,
    replyTo: config.innovationEmail,
    heading: accepted ? "Meeting confirmed" : "Meeting declined",
    details: [
      ["Reference", meeting.id],
      ["Section", summary.meetingTypeLabel],
      ["Date", longDate(meeting.date)],
      ["Time", summary.timeLabel],
      ...(note ? [["Message", note]] : [])
    ],
    text,
    html
  };
}

/* ==========================================================================
   Unit requests — student email creation and Webometrics support
   ==========================================================================

   Two forms that were previously plain email links now collect structured
   requests and deliver them to their own unit desk:

     website      — a student email (…@unn.edu.ng) creation request
     webometrics  — a lecturer's Google Scholar / ORCID issue or account help

   Both are stored as they arrive (append-only ndjson, latest line per id wins)
   so a refresh, a restart or a busy desk never loses a request.
   -------------------------------------------------------------------------- */

const UNIT_REQUESTS_FILE = path.join(config.dataDir, "unit-requests.ndjson");

const unitRequests = [];
{
  const latestById = new Map();
  for (const request of readJsonLines(UNIT_REQUESTS_FILE)) {
    if (request && typeof request.id === "string") latestById.set(request.id, request);
  }
  unitRequests.push(...latestById.values());
}

let unitRequestSequence = unitRequests.reduce((highest, request) => {
  const match = typeof request.id === "string" ? request.id.match(/(\d+)$/) : null;
  return match ? Math.max(highest, Number(match[1])) : highest;
}, 0);

const UNIT_REQUEST_PREFIX = {
  website: "ICT-W-",
  webometrics: "ICT-WM-",
  customer: "ICT-CC-",
  training: "ICT-T-",
  networking: "ICT-N-",
  hardware: "ICT-H-",
  software: "ICT-S-",
  metrics: "ICT-MT-",
  portal: "ICT-P-"
};

function nextUnitRequestId(kind) {
  unitRequestSequence += 1;
  const prefix = UNIT_REQUEST_PREFIX[kind] || "ICT-U-";
  return `${prefix}${new Date().getFullYear()}-${String(unitRequestSequence).padStart(4, "0")}`;
}

function persistUnitRequest(request) {
  const index = unitRequests.findIndex((entry) => entry.id === request.id);
  if (index >= 0) unitRequests[index] = request;
  else unitRequests.push(request);

  // Always on disk, database or not — the CMS answers these requests and the
  // website must still know them after a restart (see mirrorToDatabase).
  appendJsonLine(UNIT_REQUESTS_FILE, request);

  if (db.dbEnabled()) {
    mirrorToDatabase({
      id: request.id,
      kind: `unit-request:${request.kind}`,
      desk: request.kind,
      status: request.status === "closed" ? "closed" : request.status === "in-progress" ? "in-progress" : "new",
      payload: request,
      note: request.note || ""
    });
  }
  return request;
}

/* --- The two public forms ------------------------------------------------- */

const STUDENT_EMAIL_DOMAINS = ["unn.edu.ng"];

const EMAIL_ACCOUNT_PURPOSES = [
  "Student email address",
  "Portal and results access",
  "Course registration",
  "SIWES / internship correspondence",
  "Final year project"
];

const WEBOMETRICS_TOPICS = [
  { id: "scholar-new", label: "Create a Google Scholar account", summary: "" },
  { id: "scholar-recover", label: "Recover my Google Scholar account", summary: "" },
  { id: "scholar-update", label: "Update my Scholar profile", summary: "" },
  { id: "orcid", label: "ORCID iD setup or recovery", summary: "" },
  { id: "publication", label: "Publication not appearing", summary: "" },
  { id: "other", label: "Something else", summary: "" }
];

const UNIT_REQUEST_SCHEMAS = {
  website: {
    // No email field: the Website Unit creates the address and sends the
    // sign-in details, so the student is not asked to invent one.
    required: ["fullName", "gender", "phone", "registrationNumber", "department", "faculty", "level", "purpose"],
    lengths: {
      fullName: 120, gender: 40, phone: 30, personalEmail: 160, otherEmail: 160,
      deliveryEmail: 160,
      registrationNumber: 40, department: 120, faculty: 120, level: 40,
      programme: 120, purpose: 120, notes: 1500
    },
    options: { purpose: EMAIL_ACCOUNT_PURPOSES }
  },
  webometrics: {
    required: ["fullName", "staffEmail", "department", "topic", "description"],
    lengths: {
      fullName: 120, staffEmail: 160, phone: 30, staffId: 60, department: 120,
      faculty: 120, topic: 60, scholarUrl: 300, publicationTitle: 300, description: 3000
    },
    options: { topic: WEBOMETRICS_TOPICS.map((topic) => topic.id) }
  }
};

const LEVEL_OPTIONS = ["100", "200", "300", "400", "500", "600", "Postgraduate"];

function validateUnitRequest(kind, payload) {
  const schema = UNIT_REQUEST_SCHEMAS[kind];
  if (!schema) return "That form is not available.";

  const value = normalizePayload(payload);
  if (kind === "webometrics") {
    if (!value.fullName && value.name) value.fullName = value.name;
    if (!value.staffEmail && value.email) value.staffEmail = value.email;
    if (!value.scholarUrl && value.profileUrl) value.scholarUrl = value.profileUrl;
  }

  if (kind === "website") {
    // The Website Unit creates the mailbox. A contact email, when supplied, is
    // only for staff correspondence; it is never a Portal reply address.
    const delivery = value.deliveryEmail || "";
    if (delivery && !isEmailAddress(delivery)) {
      return "The address to send the sign-in details to does not look right.";
    }
    if (value.personalEmail && !isEmailAddress(value.personalEmail)) {
      return "Please enter a valid contact email for Website Unit replies.";
    }
  }

  if (kind === "webometrics") {
    if (value.topic && !schema.options.topic.includes(value.topic)) {
      return "Choose what you need help with.";
    }
    if (["scholar-recover", "scholar-update", "publication"].includes(value.topic) && !String(value.scholarUrl || "").trim()) {
      return "Paste the Scholar or ORCID profile link so the team can find your account.";
    }
  }

  for (const key of schema.required) {
    const raw = value[key];
    if (typeof raw !== "string" || !raw.trim()) {
      return kind === "website"
        ? "Please complete every required field in the email application."
        : "Please complete every field, including the issue you are describing.";
    }
  }

  for (const [key, max] of Object.entries(schema.lengths)) {
    if (typeof value[key] === "string" && value[key].length > max) {
      return "One of the answers is too long. Please shorten it.";
    }
  }

  // The Website Unit supplies the mailbox destination when it writes back. Its
  // optional contact email is checked separately above; other units require one.
  if (kind !== "website") {
    const email = value.staffEmail;
    if (!isEmailAddress(email)) return "Please enter a valid email address.";
  }
  if (kind === "webometrics" && value.scholarUrl) {
    try {
      const url = new URL(value.scholarUrl);
      if (!["https:", "http:"].includes(url.protocol)) return "Enter a valid Scholar or ORCID profile link.";
    } catch { return "Enter a valid Scholar or ORCID profile link."; }
  }

  if (kind === "website" && value.otherEmail && !emailDomainAllowed(value.otherEmail)) {
    return "The account address must be a valid @unn.edu.ng address.";
  }

  if (value.phone && !isPhoneNumber(value.phone)) return "Please enter a valid phone number.";

  if (kind === "website" && value.gender && !GENDER_OPTIONS.includes(value.gender)) {
    return "Choose a valid gender option.";
  }

  if (kind === "website" && value.level && !LEVEL_OPTIONS.includes(value.level)) {
    return "Choose your current level.";
  }

  return null;
}

function unitRequestSummary(request) {
  return {
    ...request,
    topicLabel:
      request.kind === "webometrics"
        ? (WEBOMETRICS_TOPICS.find((topic) => topic.id === request.topic) || {}).label || request.topic || ""
        : ""
  };
}

function countUnitRequests(kind) {
  const list = unitRequests.filter((request) => request.kind === kind);
  return {
    open: list.filter((request) => request.status === "open").length,
    inProgress: list.filter((request) => request.status === "in-progress").length,
    closed: list.filter((request) => request.status === "closed").length
  };
}

/* --- Email to the unit desk ------------------------------------------------ */

function unitRequestMessage(kind, request) {
  const isEmail = kind === "website";
  const heading = isEmail ? "Student email creation request" : "Webometrics support request";
  const rows = [];

  if (isEmail) {
    rows.push(["Student", request.fullName]);
    rows.push(["Registration number", request.registrationNumber]);
    rows.push(["Department", request.department]);
    rows.push(["Faculty", request.faculty]);
    rows.push(["Level", request.level]);
    if (request.programme) rows.push(["Programme", request.programme]);
    rows.push(["Contact email (Website Unit reply)", request.personalEmail]);
    if (request.otherEmail) rows.push(["Account to create", request.otherEmail]);
    rows.push(["Purpose", request.purpose]);
    rows.push(["Phone number", request.phone]);
    rows.push(["Gender", request.gender]);
  } else {
    rows.push(["Lecturer", request.fullName]);
    rows.push(["Staff email", request.staffEmail]);
    rows.push(["Department", request.department]);
    if (request.faculty) rows.push(["Faculty", request.faculty]);
    if (request.staffId) rows.push(["Staff ID", request.staffId]);
    if (request.phone) rows.push(["Phone number", request.phone]);
    rows.push(["Topic", (WEBOMETRICS_TOPICS.find((topic) => topic.id === request.topic) || {}).label || request.topic]);
    if (request.scholarUrl) rows.push(["Scholar / ORCID link", request.scholarUrl]);
    if (request.publicationTitle) rows.push(["Publication", request.publicationTitle]);
  }

  if (request.notes) rows.push(["Notes", request.notes]);

  const details = rows.filter(([, value]) => value);
  const text = [
    `${heading} — ${request.id}`,
    "",
    ...details.map(([label, value]) => `${label}: ${value}`),
    "",
    `Description: ${request.description}`,
    "",
    `Received: ${request.createdAt}`
  ].join("\n");

  const html = `
  <div style="font-family:Arial,Helvetica,sans-serif;color:#111;line-height:1.6;max-width:620px;">
    <p style="font-size:11px;letter-spacing:2px;color:#777;margin:0 0 6px;">ICT INNOVATION CENTER · UNN</p>
    <h2 style="margin:0 0 4px;font-size:20px;">${heading}</h2>
    <p style="margin:0 0 18px;color:#555;">Reference <strong>${request.id}</strong></p>
    <table style="border-collapse:collapse;width:100%;">
      ${details
        .map(
          ([label, value]) =>
            `<tr><td style="padding:6px 12px 6px 0;color:#666;white-space:nowrap;vertical-align:top;">${escapeHtml(label)}</td><td style="padding:6px 0;"><strong>${escapeHtml(value)}</strong></td></tr>`
        )
        .join("")}
    </table>
    <div style="margin:18px 0;padding:14px 16px;background:#f6f6f6;border-left:2px solid #111;">
      <p style="margin:0;white-space:pre-wrap;">${escapeHtml(request.description)}</p>
    </div>
    <p style="color:#777;font-size:12px;">Received ${escapeHtml(request.createdAt)}</p>
  </div>`;

  return {
    kind: `${kind === "website" ? "website" : "webometrics"}-request`,
    subject: `${heading} — ${request.id} — ${request.fullName}`,
    replyTo: request.personalEmail || request.staffEmail,
    heading,
    details,
    text,
    html
  };
}

function unitRequestDecisionMessage(request, note) {
  const isEmail = request.kind === "website";
  const first = String(request.fullName || "").split(/\s+/)[0] || "there";
  const to = isEmail ? request.personalEmail : request.staffEmail;

  const heading = isEmail ? "Your UNN email is ready" : "Your Webometrics request is resolved";
  const body = note
    ? note
    : isEmail
      ? "Your student email address has been created. Sign in with the password you receive from the ICT Center and change it on first use."
      : "The Webometrics Unit has finished work on your request.";

  const details = [
    ["Reference", request.id],
    ...(isEmail
      ? [
          ["Address", request.otherEmail || request.personalEmail],
          ["Sign-in", "https://mail.unn.edu.ng"]
        ]
      : [["Topic", (WEBOMETRICS_TOPICS.find((topic) => topic.id === request.topic) || {}).label || request.topic]])
  ];

  const text = [
    `Dear ${first},`,
    "",
    heading + ".",
    "",
    ...details.map(([label, value]) => `${label}: ${value}`),
    "",
    body,
    "",
    "ICT Innovation Center",
    "University of Nigeria, Nsukka"
  ].join("\n");

  const html = `
  <div style="font-family:Arial,Helvetica,sans-serif;color:#111;line-height:1.6;max-width:600px;">
    <h2 style="margin:0 0 14px;font-size:20px;">${heading}</h2>
    <p>Dear ${escapeHtml(first)},</p>
    <table style="border-collapse:collapse;margin:14px 0;">
      ${details
        .map(([label, value]) => `<tr><td style="padding:5px 14px 5px 0;color:#666;">${escapeHtml(label)}</td><td><strong>${escapeHtml(value)}</strong></td></tr>`)
        .join("")}
    </table>
    <p style="white-space:pre-wrap;">${escapeHtml(body)}</p>
    <p style="color:#555;margin-top:22px;">ICT Innovation Center<br>University of Nigeria, Nsukka</p>
  </div>`;

  return {
    kind: `${isEmail ? "website" : "webometrics"}-decided`,
    subject: `${heading} — ${request.id}`,
    replyTo: config.innovationEmail,
    heading,
    details,
    text,
    html,
    to
  };
}

/* --- Public handlers ------------------------------------------------------- */

async function handleUnitRequestCreate(request, response, kind) {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed." }, { Allow: "POST" });
    return;
  }
  if (!guardSubmit(request, response)) return;

  let payload;
  try {
    payload = await readJsonBody(request);
  } catch (error) {
    sendJson(response, error.status || 400, { error: error.message || "Please submit a valid request." });
    return;
  }

  const error = validateUnitRequest(kind, payload);
  if (error) {
    sendJson(response, 400, { error });
    return;
  }

  const value = normalizePayload(payload);
  const now = new Date().toISOString();
  const desk = kind === "website" ? "website" : "webometrics";

  const record = {
    id: nextUnitRequestId(kind),
    kind: desk,
    status: "open",
    createdAt: now,
    note: "",
    decidedAt: null,
    to: desk
  };

  if (kind === "website") {
    Object.assign(record, {
      fullName: value.fullName.trim(),
      gender: value.gender,
      phone: value.phone.trim(),
      personalEmail: (value.personalEmail || "").trim(),
      otherEmail: (value.otherEmail || "").trim(),
      registrationNumber: value.registrationNumber.trim(),
      department: value.department.trim(),
      faculty: value.faculty.trim(),
      level: value.level,
      programme: (value.programme || "").trim(),
      purpose: value.purpose,
      description: (value.notes || "").trim() || value.purpose
    });
  } else {
    Object.assign(record, {
      fullName: value.fullName.trim(),
      staffEmail: value.staffEmail.trim(),
      phone: (value.phone || "").trim(),
      staffId: (value.staffId || "").trim(),
      department: value.department.trim(),
      faculty: (value.faculty || "").trim(),
      topic: value.topic,
      scholarUrl: (value.scholarUrl || "").trim(),
      publicationTitle: (value.publicationTitle || "").trim(),
      description: value.description.trim()
    });
  }

  persistUnitRequest(record);
  console.log(`[desk] ${record.id} ${kind} request from ${record.fullName}`);

  // The desk receives the request as email as well as on the dashboard.
  deliver(unitRequestMessage(kind, record), { requestId: record.id }).catch((deliveryError) =>
    console.error(`[desk] Could not email the ${desk} desk:`, deliveryError.message)
  );

  // Live desks only get a nudge; they refetch through the protected endpoint.
  notifyStaff();

  sendJson(response, 201, { request: unitRequestSummary(record), reference: record.id, desk }, {});
}

/* ==========================================================================
   Desk requests — one engine for every unit's form
   ==========================================================================

   Each unit on the site has a form. Whatever is typed into it belongs to that
   unit's own dashboard, and only that dashboard:

     customer    a complaint or question        → Customer Service
     networking  a department's network fault   → Networking
     hardware    a repair request               → Hardware
     software    a project brief                → Software
     metrics     a Google Scholar / ORCID issue → Metrics (Webometrics)
     training    a course registration          → Training
     website     a student email to be created   → Website
     portal      portal support                 → Portal

   Approval is separate from delivery. Only two desks are gated by the director
   (meeting bookings in Innovation, and Portal tickets); everything else lands
   on its desk immediately. That gate lives in the CMS, not here — this layer
   only has to put the request where it belongs and say so truthfully.
*/

/** Which fields each desk's form must carry, and how long they may be. */
const DESK_SCHEMAS = {
  customer: {
    label: "Customer care request",
    required: ["name", "email", "department", "description"],
    lengths: { name: 120, email: 160, phone: 30, department: 120, faculty: 120,
      regNumber: 40, level: 40, category: 60, description: 3000 },
    options: {}
  },
  networking: {
    label: "Networking request",
    required: ["name", "email", "department", "description"],
    lengths: { name: 120, email: 160, phone: 30, department: 120, faculty: 120,
      staffId: 60, location: 160, urgency: 40, description: 3000 },
    options: {}
  },
  hardware: {
    label: "Hardware request",
    // This form names its fields `issue` and `details`; the engine accepts
    // either spelling so the desk gets what the visitor actually typed.
    required: ["name", "email", "deviceType", "issue"],
    lengths: { name: 120, gender: 40, email: 160, phone: 30, department: 160,
      faculty: 120, deviceType: 120, makeModel: 160, deviceTag: 80,
      issue: 3000, details: 1500, description: 3000 },
    options: {}
  },
  software: {
    label: "Software request",
    required: ["name", "email", "department", "description"],
    lengths: { name: 120, gender: 40, email: 160, phone: 30, department: 120,
      websiteType: 120, projectType: 120, budget: 80, timeline: 160,
      features: 3000, domainHosting: 1000, description: 3000 },
    options: {}
  },
  metrics: {
    label: "Metrics request",
    required: ["name", "email", "department", "topic", "description"],
    lengths: { name: 120, email: 160, phone: 30, department: 120, faculty: 120,
      staffId: 60, topic: 60, profileUrl: 300, description: 3000 },
    options: { topic: WEBOMETRICS_TOPICS.map((topic) => topic.id) }
  },
  training: {
    label: "Training registration",
    required: ["name", "email", "guardianName", "guardianPhone", "course"],
    lengths: { name: 120, gender: 40, phone: 30, email: 160, guardianName: 120,
      guardianPhone: 30, course: 60, notes: 1500 },
    options: {}
  },
  website: {
    label: "Student email request",
    required: ["fullName", "gender", "phone", "registrationNumber", "department", "faculty", "level", "purpose"],
    lengths: { fullName: 120, gender: 40, phone: 30, personalEmail: 160, otherEmail: 160, deliveryEmail: 160,
      registrationNumber: 40, department: 120, faculty: 120, level: 40,
      programme: 120, purpose: 120, notes: 1500 },
    options: { purpose: EMAIL_ACCOUNT_PURPOSES }
  },
  portal: {
    label: "Portal support request",
    required: ["name", "email", "regNumber", "department", "description"],
    lengths: { name: 120, email: 160, phone: 30, regNumber: 40, department: 120,
      faculty: 120, level: 40, issueId: 60, description: 3000 },
    options: {}
  }
};

/** The fields a desk's card should show, in the order an officer reads them. */
const DESK_FIELD_LABELS = {
  name: "Name", fullName: "Full name", email: "Email", phone: "Phone",
  department: "Department", faculty: "Faculty", regNumber: "Registration number",
  registrationNumber: "Registration number", level: "Level", staffId: "Staff ID",
  location: "Where the fault is", urgency: "Urgency", deviceType: "Device",
  deviceTag: "Asset tag", issue: "Reported issue", projectType: "Project type", budget: "Budget",
  timeline: "Timeline", topic: "What is needed", profileUrl: "Profile link",
  course: "Course", guardianName: "Guardian", guardianPhone: "Guardian phone",
  websiteType: "Type of website", features: "Pages and features",
  domainHosting: "Domain / hosting", makeModel: "Make and model",
  programme: "Programme", purpose: "Purpose", category: "Category",
  issueId: "Issue"
};

function validateDeskRequest(kind, payload) {
  const schema = DESK_SCHEMAS[kind];
  if (!schema) return "That form is not available.";

  const value = normalizePayload(payload);

  for (const key of schema.required) {
    const raw = value[key];
    if (typeof raw !== "string" || !raw.trim()) {
      return "Please fill in every required field so the team can act on it.";
    }
  }

  for (const [key, max] of Object.entries(schema.lengths)) {
    if (typeof value[key] === "string" && value[key].length > max) {
      return "One of the answers is too long. Please shorten it.";
    }
  }

  if (value.email && !isEmailAddress(value.email)) {
    return "That email address does not look right. Please check it.";
  }
  if (kind === "website" && value.personalEmail && !isEmailAddress(value.personalEmail)) {
    return "Please enter a valid contact email for Website Unit replies.";
  }
  if (kind === "website" && value.otherEmail && !emailDomainAllowed(value.otherEmail)) {
    return "The account address must be a valid @unn.edu.ng address.";
  }

  if (schema.options.topic && value.topic && !schema.options.topic.includes(value.topic)) {
    return "Choose what you need help with.";
  }

  return "";
}

/** One line that tells an officer what the request is about, before opening it. */
function deskRequestTitle(kind, record) {
  if (kind === "customer" && record.category) return record.category;
  if (kind === "metrics") {
    const topic = WEBOMETRICS_TOPICS.find((entry) => entry.id === record.topic);
    return topic ? topic.label : "Metrics request";
  }
  if (kind === "training") return `Training — ${record.course || "course"}`;
  if (kind === "hardware") return record.deviceType ? `${record.deviceType} fault` : "Hardware support";
  if (kind === "networking") return record.urgency === "urgent" ? "Urgent network fault" : "Network fault";
  if (kind === "software") return record.projectType || "Software project";
  if (kind === "website") return "Student email to create";
  if (kind === "portal") return "Portal support";
  return DESK_SCHEMAS[kind] ? DESK_SCHEMAS[kind].label : "Request";
}

/** The request as the officer's card shows it. */
function deskRequestSummary(record) {
  const rows = [];
  for (const [key, label] of Object.entries(DESK_FIELD_LABELS)) {
    const value = record[key];
    if (value && String(value).trim() && String(value).trim() !== String(record.description || "").trim()) {
      rows.push([label, String(value).trim()]);
    }
  }
  return {
    id: record.id,
    kind: record.kind,
    status: record.status,
    createdAt: record.createdAt,
    title: deskRequestTitle(record.kind, record),
    name: record.name || record.fullName || "",
    email: record.email || record.personalEmail || record.staffEmail || record.deliveryEmail || "",
    description: record.description || "",
    details: rows,
    // What the officer typed back, once they have answered.
    messages: record.messages || []
  };
}

/**
 * Email a desk about its own request.
 *
 * This goes to the desk's address, never to the person who submitted: a visitor
 * is only emailed when a person has decided something and chosen to reply.
 */
function deskRequestMessage(kind, record) {
  const schema = DESK_SCHEMAS[kind] || { label: "Request" };
  const summary = deskRequestSummary(record);
  const details = summary.details;
  const text = [
    `${schema.label} — ${record.id}`,
    "",
    ...details.map(([label, value]) => `${label}: ${value}`),
    "",
    "What they wrote:",
    record.description || "(nothing more)",
    "",
    `Received: ${record.createdAt}`
  ].join("\n");

  return {
    subject: `${record.id} — ${summary.title}`,
    heading: schema.label,
    text,
    details,
    replyTo: record.email || record.personalEmail || config.innovationEmail,
    kind: `desk-${kind}`
  };
}

/**
 * A desk officer answering the person who wrote in.
 *
 * This is the only path by which a visitor hears back about a desk request, and
 * it runs only when a person pressed a button and typed a message — never
 * automatically. The reply goes from the Center's mailbox to the address on the
 * request.
 */
async function handleDeskRequestReply(request, response, id) {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed." }, { Allow: "POST" });
    return;
  }
  if (!bridgeAuthorised(request)) {
    sendJson(response, 401, { error: "Not authorised." });
    return;
  }

  const unit = unitRequests.find((entry) => entry.id === id);
  const ticket = unit ? null : tickets.find((entry) => entry.id === id);
  const registration = unit || ticket ? null : portalRegistrations.get(id);
  const record = unit || ticket || registration;
  if (!record) {
    sendJson(response, 404, { error: "That request was not found." });
    return;
  }

  let body;
  try {
    body = await readJsonBody(request);
  } catch (error) {
    sendJson(response, error.status || 400, { error: error.message || "Please send valid JSON." });
    return;
  }

  // Done is a state change, not an email. It is authorized by the same bridge
  // token and never requires a student address or sends a message.
  if (body.close === true) {
    if (!ticket) {
      sendJson(response, 400, { error: "Done can only close a Portal support ticket." });
      return;
    }
    const closedAt = new Date().toISOString();
    ticket.status = "closed";
    ticket.outcome = "done";
    ticket.resolvedAt = closedAt;
    persistTicket(ticket);
    sendJson(response, 200, {
      request: {
        id: ticket.id,
        status: ticket.status,
        messages: ticket.messages || [],
        outcome: ticket.outcome,
        summonedAt: ticket.summonedAt || null,
        resolvedAt: ticket.resolvedAt
      },
      closed: true,
      done: true,
      emailed: false,
      channel: null
    });
    return;
  }

  const nextStep = String(body.nextStep || "").trim();
  if (nextStep && !["visit", "payment", "done"].includes(nextStep)) {
    sendJson(response, 400, { error: "That Portal next-step action is not valid." });
    return;
  }

  // The CMS supplies the complete, staff-reviewed message. The website only
  // transports it; it never constructs a special instruction on the server.
  const message = String(body.message || "").trim();
  if (!message || message.length > 4000) {
    sendJson(response, 400, { error: "Type a message of up to 4000 characters before sending it." });
    return;
  }

  const requestedStatus = String(body.status || "");
  if (requestedStatus && !["in-progress", "closed"].includes(requestedStatus)) {
    sendJson(response, 400, { error: "Status must be in-progress or closed." });
    return;
  }
  const outcome = String(body.outcome || "").trim();
  if (outcome && !/^[a-z][a-z-]{0,39}$/.test(outcome)) {
    sendJson(response, 400, { error: "That request outcome is not valid." });
    return;
  }

  const typedTo = String(body.to || "").trim();
  let to;
  if (ticket || registration) {
    // An explicitly typed address is always honoured and validated. Without
    // one, prefer a stored student-facing UNN address over a personal email.
    const candidates = [record.requestedEmail, record.deliveryEmail, record.student && record.student.email, record.email, record.personalEmail, record.staffEmail]
      .map((value) => String(value || "").trim())
      .filter(Boolean);
    to = typedTo || candidates.find(emailDomainAllowed) || candidates[0] || "";
  } else {
    to = typedTo || record.email || record.personalEmail || record.staffEmail || record.deliveryEmail ||
      (record.student && record.student.email) || record.requestedEmail || "";
  }
  // Portal correspondence is for the verified university address only. A
  // student without one is directed to the Website Unit's email application.
  if ((ticket || registration) && !emailDomainAllowed(to)) {
    sendJson(response, to ? 403 : 400, {
      code: "UNN_EMAIL_REQUIRED",
      error: to
        ? "Portal replies require a valid @unn.edu.ng address. Apply for a university email through the Website Unit at /?page=website."
        : "A valid student @unn.edu.ng address is required before sending. If the student does not have one, apply through the Website Unit at /?page=website.",
      websiteUnitPath: "/?page=website"
    });
    return;
  }
  if (to && !isEmailAddress(to)) {
    sendJson(response, 400, { error: "That address does not look right. Please check it." });
    return;
  }
  if (!to) {
    sendJson(response, 400, {
      error: "This request has no address on it. Type where the reply should go before sending."
    });
    return;
  }
  if (unit && typedTo) record.deliveryEmail = to;
  if (registration && typedTo) record.requestedEmail = to;

  const title = ticket ? (ticket.issue && ticket.issue.label) || "Portal support"
    : registration ? "Student registration review" : deskRequestTitle(record.kind, record);
  const delivered = await deliverAndDescribe(
    {
      subject: `${record.id} — ${title}`,
      heading: "Update on your request",
      text: message,
      details: [
        ["Reference", record.id],
        ["What you asked about", title],
        ["Your message", record.description || ""]
      ],
      replyTo: config.smtpFromEmail || config.mailFromEmail || config.innovationEmail,
      kind: ticket ? "portal-reply" : registration ? "portal-registration-reply" : `desk-reply-${record.kind}`
    },
    { requestId: record.id },
    to
  );
  if (!delivered.channel) {
    sendJson(response, 502, {
      error: `The reply could not be sent: ${delivered.error || "no delivery channel is available"}`
    });
    return;
  }

  const entry = {
    from: body.author || "cms",
    at: new Date().toISOString(),
    text: message,
    ...(nextStep ? { nextStep } : {}),
    deliveryStatus: delivered.channel === "email" ? "emailed" : delivered.channel === "file" ? "saved-locally" : "not-sent",
    deliveryError: delivered.error || (delivered.channel === "file" ? "Saved locally; no email was sent." : "")
  };
  record.messages = [...(record.messages || []), entry];

  if (unit) {
    if (requestedStatus) record.status = requestedStatus;
    else if (!record.status || ["open", "new"].includes(record.status)) record.status = "in-progress";
    persistUnitRequest(record);
  } else if (ticket) {
    if (requestedStatus) record.status = requestedStatus;
    else if (["open", "new"].includes(record.status)) record.status = "in-progress";
    if (outcome) {
      record.outcome = outcome;
      if (outcome === "visit") record.summonedAt = entry.at;
      if (outcome === "done") record.resolvedAt = entry.at;
    }
    persistTicket(record);
  } else {
    if (requestedStatus) record.status = requestedStatus;
    persistPortalRegistration(record);
  }
  console.log(`[desk] ${record.id} answered by ${body.author || "cms"}; delivery=${delivered.channel || "not-sent"}`);

  const requestBody = unit
    ? deskRequestSummary(record)
    : {
        id: record.id,
        status: record.status,
        messages: record.messages,
        outcome: record.outcome || null,
        summonedAt: record.summonedAt || null,
        resolvedAt: record.resolvedAt || null
      };
  sendJson(response, 200, {
    request: requestBody,
    emailed: delivered.channel === "email",
    channel: delivered.channel || null,
    deliveryError: delivered.error || (delivered.channel === "file" ? "Saved locally; no email was sent." : "")
  });
}

/** Create a request for a desk, put it on that desk's dashboard, and log it. */
async function handleDeskRequestCreate(request, response, kind) {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed." }, { Allow: "POST" });
    return;
  }
  if (!guardSubmit(request, response)) return;

  let payload;
  try {
    payload = await readJsonBody(request);
  } catch (error) {
    sendJson(response, error.status || 400, { error: error.message || "Please submit a valid request." });
    return;
  }

  // Each desk counts its own submissions. `guardSubmit` above only proved the
  // caller is a browser; this is the limit that keeps one desk's queue honest.
  const deskLimit = deskLimiter.check(`desk:${kind}:${clientIp(request)}`);
  if (!deskLimit.allowed) {
    sendJson(
      response,
      429,
      { error: "You have sent several requests in a short time. Please wait a few minutes and try again." },
      { "Retry-After": String(deskLimit.retryAfterSeconds) }
    );
    return;
  }

  const validationError = validateDeskRequest(kind, payload);
  if (validationError) {
    sendJson(response, 400, { error: validationError });
    return;
  }

  const value = normalizePayload(payload);
  const now = new Date().toISOString();

  const record = {
    id: nextUnitRequestId(kind),
    kind,
    status: "open",
    createdAt: now,
    note: "",
    decidedAt: null,
    to: kind,
    messages: []
  };

  // Copy every known field, trimmed, so nothing a visitor typed is lost.
  for (const key of Object.keys(DESK_SCHEMAS[kind].lengths)) {
    const raw = value[key];
    record[key] = typeof raw === "string" ? raw.trim() : raw || "";
  }
  // The name field differs per form; keep one canonical copy for the card.
  if (!record.name) record.name = record.fullName || "";
  // Hardware's free-text box is called "issue"; the card and the desk email
  // read "description". Keep the visitor's words, under the name we use.
  if (!record.description && record.issue) record.description = record.issue;
  if (!record.email && record.staffEmail) record.email = record.staffEmail;

  persistUnitRequest(record);
  console.log(`[desk] ${record.id} ${kind} request from ${record.name || record.email}`);

  // The desk hears about it by email as well as on the dashboard. A mail
  // failure never loses the request: it is already on disk and mirrored.
  deliver(deskRequestMessage(kind, record), { requestId: record.id }).catch((error) =>
    console.error(`[desk] Could not email the ${kind} desk:`, error.message)
  );

  notifyStaff();

  sendJson(response, 201, {
    reference: record.id,
    desk: kind,
    message: "Successful — the team will get back to you."
  });
}

/* --- Desk handlers --------------------------------------------------------- */

/* --- Zoom room -------------------------------------------------------------
 * Two separate things happen to a booking:
 *
 *   1. Accepting reserves the room and the four-hour block, and the client's
 *      confirmation email carries the room and the time frame. This never
 *      touches Zoom.
 *   2. "Put it on Zoom" on the accepted card creates the real scheduled
 *      meeting on the Unit's account (see createZoomMeeting below), and the
 *      join link is emailed only after Zoom confirms it.
 *
 * Keeping them apart means a reply can go out even when Zoom is unreachable,
 * and no email ever promises a meeting link that does not exist.
 */

function zoomJoinLink(meeting) {
  const template = config.zoomLinkTemplate;
  if (!template) return "";
  return template
    .replace(/\{room\}/g, encodeURIComponent(meeting.zoomRoom || "ICT Conference Room"))
    .replace(/\{id\}/g, encodeURIComponent(meeting.id || ""))
    .replace(/\{date\}/g, encodeURIComponent(meeting.date || ""));
}

/*
 * --- Zoom API (Server-to-Server OAuth) -------------------------------------
 * Zoom cannot be driven from an email address alone: the account must issue a
 * Server-to-Server OAuth app (Account ID, Client ID, Client Secret) with the
 * meeting-write scope ("meeting:write:meeting:admin", or "meeting:write:admin" on
 * older accounts). Those live in the environment, never in the browser.
 *
 * The token is cached for its lifetime, and every failure is turned into a
 * plain-English reason so the officer sees why Zoom did not create a meeting
 * instead of a stack trace.
 */
// Overridable so a test double can stand in for Zoom; unset means the real API.
const ZOOM_OAUTH_URL = (process.env.ZOOM_OAUTH_URL || "https://zoom.us/oauth/token").trim();
const ZOOM_API_BASE = (process.env.ZOOM_API_BASE || "https://api.zoom.us/v2").trim();
// Every Zoom call is bounded, so a silent network never holds a booking open.
const ZOOM_TIMEOUT_MS = 15_000;

/**
 * Bookings with a decision being applied right now.
 *
 * Accepting awaits Zoom, and the status is written only when that returns, so
 * without this two callers can both pass the guard and both create a meeting.
 */
const decisionInFlight = new Set();

const zoomState = {
  token: "",
  tokenExpiresAt: 0,
  lastError: ""
};

function zoomConfigured() {
  return Boolean(config.zoomAccountId && config.zoomClientId && config.zoomClientSecret);
}

function zoomStatus() {
  return {
    configured: zoomConfigured(),
    account: config.zoomAccount,
    durationMinutes: config.zoomMeetingDurationMinutes,
    reason: zoomConfigured()
      ? ""
      : "Add ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID and ZOOM_CLIENT_SECRET to create the meeting on Zoom automatically.",
    lastError: zoomState.lastError
  };
}

/** A short, human explanation for a Zoom API failure. */
function zoomErrorMessage(status, body) {
  const code = body && (body.code || (body.error && body.error.code));
  const message = (body && (body.message || (body.error && body.error.message))) || "";

  if (status === 401) {
    return "Zoom rejected the credentials. Check the Account ID, Client ID and Client Secret, and that the app is activated.";
  }
  if (status === 403) {
    return `The Zoom app is not allowed to do this${code ? ` (code ${code})` : ""}. In the Zoom app, under Scopes, add "meeting:write:meeting:admin" (older accounts show "meeting:write:admin"), then reactivate the app.`;
  }
  if (status === 404) {
    return `Zoom does not know the account ${config.zoomAccount}. Check ZOOM_ACCOUNT — it must be the licensed user the meetings belong to.`;
  }
  if (status === 429) {
    return "Zoom is rate-limiting this account. Try again in a moment.";
  }
  if (code === 300) {
    return "That Zoom account is not allowed to schedule meetings on this licence.";
  }
  return message
    ? `Zoom said: ${message}${code ? ` (code ${code})` : ""}`
    : `Zoom returned HTTP ${status}.`;
}

async function zoomAccessToken() {
  if (zoomState.token && Date.now() < zoomState.tokenExpiresAt - 60_000) return zoomState.token;

  const basic = Buffer.from(`${config.zoomClientId}:${config.zoomClientSecret}`).toString("base64");
  const body = new URLSearchParams({
    grant_type: "account_credentials",
    account_id: config.zoomAccountId
  });

  // A timeout is not optional here. Without one a socket that never answers
  // leaves Accept (or Release) waiting until the client gives up, and the
  // officer is left not knowing whether Zoom created the meeting.
  const response = await fetch(ZOOM_OAUTH_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body,
    signal: AbortSignal.timeout(ZOOM_TIMEOUT_MS)
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.access_token) {
    // The OAuth endpoint explains itself in `reason`; that is worth more than
    // the HTTP status on its own.
    const detail = payload.reason || payload.message || "";
    const friendly = zoomErrorMessage(response.status, payload);
    throw new Error(detail ? `${friendly} Zoom said: ${detail}.` : friendly);
  }

  zoomState.token = payload.access_token;
  zoomState.tokenExpiresAt = Date.now() + Number(payload.expires_in || 3600) * 1000;
  return zoomState.token;
}

/**
 * The meeting's title, in one place.
 *
 * Zoom shows it on the card and the CMS shows it on the booking card, so both
 * must say the same thing: the department, then what kind of meeting it is.
 */
function meetingTitle(meeting) {
  const subject = titleCaseDepartment(meeting.department) || "ICT Innovation Center";
  // The card reads "department — kind". A description with no recognisable
  // kind still gets the em dash, so the topic never sinks to a bare department.
  const kind = meetingKind(meeting.description) || "Meeting";
  return `${subject} — ${kind}`.slice(0, 200);
}

/**
 * A department as it should read in a title.
 *
 * Clients type "pharmacy", "PCL 611 advanced general pharmacology" or
 * "COMPUTER SCIENCE DEPT." — a title needs "Pharmacy" and "PCL 611 Advanced
 * General Pharmacology". Only words that are entirely upper- or lower-case are
 * touched, so an acronym or a course code in the middle is left alone.
 */
const SMALL_WORDS = new Set(["of", "and", "the", "for", "in", "at", "on", "to", "a", "an"]);

/** Department names that are really acronyms, however they were typed. */
const DEPARTMENT_ACRONYMS = { ict: "ICT", unn: "UNN", cs: "CS", csse: "CSSE", ce: "CE", me: "ME" };

function titleCaseDepartment(text) {
  const cleaned = String(text || "").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  // "Computer Science Dept." → "Computer Science", not "Computer Science ."
  const stripped = cleaned
    .replace(/[\s,]*(?:dept\.?|department)\.?\s*$/i, "")
    .replace(/[\s,]+$/, "")
    .trim();

  const acronym = DEPARTMENT_ACRONYMS[stripped.toLowerCase()];
  if (acronym) return acronym;

  let first = true;
  return stripped
    .split(" ")
    .map((word) => {
      if (!word) return word;
      // Leave codes and acronyms alone: PCL, 611, UNN, B.Sc.
      if (/[0-9]/.test(word)) return word;
      if (word.length <= 4 && word === word.toUpperCase()) return word;
      // A title reaches us in caps ("PHARMACY") and loses its dotted form
      // ("B.Sc." → "B.sc."), so restore a trailing dot for single-letter parts.
      // Small joining words stay lowercase unless they open the title.
      const lower = word.toLowerCase();
      const opens = first;
      first = false;
      if (SMALL_WORDS.has(lower) && !opens) return lower;
      const fixed = lower.replace(/\b([a-z])\./g, (m, ch) => `${ch.toUpperCase()}.`);
      return fixed.charAt(0).toUpperCase() + fixed.slice(1);
    })
    .join(" ");
}

/**
 * The one-word subject of the meeting, taken from the client's own wording.
 *
 * Zoom's card is read at a glance and the description is already on the agenda,
 * so the title only needs to say *what kind of thing* this is.
 */
function meetingKind(description) {
  const text = String(description || "").toLowerCase();
  const kinds = [
    [/\b(lecture|lectures|class|classes|teaching|course|seminar)\b/, "Lecture"],
    [/\b(exam|examination|test|assessment|quiz)\b/, "Examination"],
    [/\b(workshop|training|train|bootcamp)\b/, "Workshop"],
    [/\b(defence|defense|viva)\b/, "Defence"],
    [/\b(interview)\b/, "Interview"],
    [/\b(meeting|discussion|review|briefing|consultation|consult)\b/, "Meeting"],
    [/\b(demo|demonstration|presentation|pitch)\b/, "Presentation"],
    [/\b(support|repair|fix|setup|installation|configure)\b/, "Support session"],
    [/\b(visit|tour|inspection)\b/, "Visit"]
  ];
  for (const [pattern, label] of kinds) if (pattern.test(text)) return label;
  return "";
}

/**
 * Create the scheduled Zoom meeting for an accepted booking.
 *
 * The four-hour block is booked as one meeting, starting at the block's hour in
 * West Africa Time. Returns { ok, meeting } or { ok: false, reason }.
 */
async function createZoomMeeting(meeting, day = null) {
  if (!zoomConfigured()) {
    return { ok: false, reason: zoomStatus().reason, skipped: true };
  }

  // The client's own frame, in Africa/Lagos, from the stored minutes. For a
  // booking that runs over several days this is called once per day, with that
  // day's own date and frame.
  const minutes = day
    ? { start: day.startMinutes, end: day.endMinutes }
    : bookingMinutes(meeting) || { start: 9 * 60, end: 13 * 60 };
  const date = (day && day.date) || meeting.date;
  const startHour = String(Math.floor(minutes.start / 60)).padStart(2, "0");
  const startMinute = String(minutes.start % 60).padStart(2, "0");
  const startTime = `${date}T${startHour}:${startMinute}:00`;

  // How long the meeting really is. This used to be a fixed four hours from
  // ZOOM_DURATION_MINUTES, so a one-hour request became a four-hour room.
  const durationMinutes = Math.max(15, minutes.end - minutes.start);

  /*
   * The Zoom card is read at a glance, so it follows the schedule's own shape:
   *
   *   PCL 611 Advanced General Pharmacology      ← department + what it is
   *   10:00 AM – 1:00 PM                          ← Zoom prints this itself
   *   Host: ICT ZOOM5                             ← Zoom prints this itself
   *   Meeting ID: 954 8849 5642                   ← Zoom prints this itself
   *
   * Only the first line is ours; Zoom renders the rest from start_time,
   * duration and the account the meeting belongs to. So the title carries the
   * department and the substance of the request, and nothing about our internal
   * reference numbers.
   */
  const department = String(meeting.department || "University of Nigeria").trim();
  const purpose = String(meeting.description || "").replace(/\s+/g, " ").trim();

  // A title, not a sentence. "PCL 611 Advanced General Pharmacology — Lecture"
  // reads on a card; gluing the whole description onto the department produced
  // "… Pharmacology Lecture on cholinergic drugs and anticholinest…", which is
  // the same information truncated in the worst place. The substance moves to
  // the agenda, where Zoom shows it on the meeting's own page.
  const subject = titleCaseDepartment(department);
  const topic = meetingTitle(meeting);

  const agenda = [
    purpose,
    "",
    `Department: ${subject}`,
    `Requested by: ${meeting.name} (${meeting.email})`,
    `Time frame: ${rangeLabel(minutes.start, minutes.end)} (West Africa Time)`,
    meeting.location ? `Location: ${meeting.location}` : "",
    `Reference: ${meeting.id}`,
    meeting.note ? `Note from the ICT Center: ${String(meeting.note).slice(0, 300)}` : ""
  ]
    .filter((line) => line !== "")
    .join("\n");

  try {
    const token = await zoomAccessToken();
    const response = await fetch(
      `${ZOOM_API_BASE}/users/${encodeURIComponent(config.zoomAccount)}/meetings`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          topic,
          type: 2, // scheduled meeting
          start_time: startTime,
          duration: durationMinutes,
          timezone: "Africa/Lagos",
          agenda,
          settings: {
            join_before_host: true,
            waiting_room: false,
            approval_type: 2,
            audio: "both",
            host_video: true,
            participant_video: true,
            mute_upon_entry: true
          }
        }),
        signal: AbortSignal.timeout(ZOOM_TIMEOUT_MS)
      }
    );

    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      zoomState.lastError = zoomErrorMessage(response.status, payload);
      return { ok: false, reason: zoomState.lastError };
    }

    zoomState.lastError = "";

    // Record which mailbox actually owns the meeting, and complain when it is
    // not the one the Centre expects to find it under. This is the difference
    // between "Zoom made a room" and "the room is in my schedule": a meeting
    // created on a different licensed user links fine and appears nowhere in the
    // account the officer is looking at, which is impossible to diagnose from
    // the CMS because the join link still works.
    const hostEmail = String(payload.host_email || "").toLowerCase();
    const wanted = String(config.zoomAccount || "").toLowerCase();
    const wrongHost = Boolean(hostEmail && wanted && hostEmail !== wanted);
    if (wrongHost) {
      zoomState.lastError = `Zoom created the meeting on ${hostEmail}, not on ${config.zoomAccount}. It will not appear in the schedule of ${config.zoomAccount}. Set ZOOM_ACCOUNT to the mailbox reported here, and give that user a licence at https://zoom.us/billing — see the note below.`;
      console.error(`[zoom] ${meeting.id} HOST MISMATCH: created on ${hostEmail}, expected ${wanted}`);
      console.error(`[zoom] The meeting only appears in the schedule of the host, and only a licensed user gets one.`);
    }

    return {
      ok: true,
      wrongHost,
      meeting: {
        id: String(payload.id || ""),
        hostEmail,
        // The host's own "start" link is what puts the officer in as host. It is
        // kept beside the join link so the CMS can offer both.
        startUrl: payload.start_url || "",
        topic: payload.topic || topic,
        joinUrl: payload.join_url || "",
        password: payload.password || "",
        startTime: payload.start_time || startTime,
        duration: payload.duration || durationMinutes,
        createdAt: new Date().toISOString()
      }
    };
  } catch (error) {
    zoomState.lastError = error.message || "Zoom could not be reached.";
    return { ok: false, reason: zoomState.lastError };
  }
}

async function deleteZoomMeeting(zoomMeetingId) {
  if (!zoomConfigured() || !zoomMeetingId) return { ok: false, skipped: true };
  try {
    const token = await zoomAccessToken();
    // Creating a meeting is POST /users/{user}/meetings, but managing one is
    // /meetings/{id}: Zoom does not accept the user path for delete. I had
    // mirrored the create path here, Zoom answered 404 "endpoint not
    // recognized", and the 404 branch below read that as "already gone" — so a
    // release reported success while the room stayed live. Verified against
    // the real API: /meetings/{id} is the endpoint that answers.
    const response = await fetch(
      `${ZOOM_API_BASE}/meetings/${encodeURIComponent(zoomMeetingId)}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(ZOOM_TIMEOUT_MS)
      }
    );
    if (response.status === 204) return { ok: true };
    // 404 from this endpoint means the meeting is no longer there.
    if (response.status === 404) return { ok: true, alreadyGone: true };
    const payload = await response.json().catch(() => ({}));
    return { ok: false, reason: zoomErrorMessage(response.status, payload) };
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

function reserveZoomRoom(meeting) {
  // The room the client picked, not a default from the section. Overwriting it
  // here would have moved a Hall booking into the Conference Room on accept.
  const roomName = venueLabel(venueOf(meeting));
  meeting.room = roomName;
  meeting.zoomRoom = roomName;
  meeting.zoomAccount = config.zoomAccount;
  // The join link only exists once Zoom has actually created the meeting, or
  // when the deployment supplies a fixed ZOOM_LINK template.
  meeting.zoomLink =
    meeting.zoomJoinUrl || zoomJoinLink({ ...meeting, zoomRoom: roomName }) || "";
  meeting.zoomReservedAt = new Date().toISOString();
  // The frame the client asked for, not a fixed four-hour block.
  const minutes = bookingMinutes(meeting) || { start: 9 * 60, end: 13 * 60 };
  meeting.timeLabel = rangeLabel(minutes.start, minutes.end);
  meeting.durationHours = Math.round(((minutes.end - minutes.start) / 60) * 10) / 10;
  return meeting;
}

/* --- Live notifications ---------------------------------------------------- */

/*
 * There used to be a staff desk here: nine unit codes, one cookie per desk,
 * a sign-in route and an SSE stream the desks listened to. The desk was
 * removed from the product — the CMS on :4000 is the only way staff see
 * requests now — so nothing can create a session and nothing can subscribe.
 * The publisher below is kept as a no-op seam because the request paths call
 * it: if a live view is ever added back, it plugs in here and no caller
 * changes.
 */
function notifyStaff() {
  /* intentionally empty */
}

/* ==========================================================================
   8. Static files
   --------------------------------------------------------------------------
   Only files that are part of the website may be served. Everything else —
   `.env`, `server.js`, `.git/`, `data/`, README — answers 404, so a
   misconfiguration can never leak credentials or server source.
   ========================================================================== */

const PUBLIC_FILES = new Set(["index.html", "styles.css", "app.js"]);
const PUBLIC_DIRS = ["assets"];

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2"
};

function isPublicRequest(relativePath) {
  const normalized = relativePath.split(path.sep).join("/");
  if (PUBLIC_FILES.has(normalized)) return true;
  return PUBLIC_DIRS.some((dir) => normalized.startsWith(`${dir}/`));
}

function serveFile(request, response, filePath, status = 200) {
  fs.stat(filePath, (statError, stats) => {
    if (statError || !stats.isFile()) {
      sendNotFound(request, response);
      return;
    }

    const isHtml = filePath.endsWith(".html");
    const baseHeaders = {
      "Content-Type": CONTENT_TYPES[path.extname(filePath).toLowerCase()] || "application/octet-stream",
      "Last-Modified": stats.mtime.toUTCString(),
      // app.js and styles.css carry the behaviour of the meeting form, and a
      // stale copy against a newer server is exactly how a fixed page keeps
      // showing the old screens. They are a few dozen KB, so they are
      // revalidated on every load instead of trusted for an hour.
      "Cache-Control": isHtml || /\.(?:js|css)$/i.test(filePath) ? "no-cache" : "public, max-age=3600",
      "Content-Security-Policy": CONTENT_SECURITY_POLICY,
      ...SECURITY_HEADERS
    };

    // The home page is assembled from the file plus the values in the database
    // before anything is written, because the length of the body is only known
    // once substitution has run. Everything else streams untouched.
    // The home page is rendered even with no database configured: the CMS
    // link in the footer comes from the environment, and it has to appear
    // whether or not there is content to substitute.
    const isHomePage = path.basename(filePath) === "index.html";

    (isHomePage
      ? renderHomePage(fs.readFileSync(filePath, "utf8")).catch((error) => {
          // A database hiccup must never take the home page down.
          console.error("[content] Render failed, serving the file as-is:", error.message);
          return fs.readFileSync(filePath, "utf8");
        })
      : Promise.resolve(null)
    ).then((rendered) => {
      const body = rendered === null ? fs.readFileSync(filePath) : Buffer.from(rendered, "utf8");

      // The ETag covers the rendered bytes, so an editor's change is never
      // masked by a 304 for a browser that already has the previous version.
      const digest = nodeCrypto.createHash("sha256").update(body).digest("hex").slice(0, 20);
      const etag = `W/"${body.length.toString(16)}-${digest}"`;
      const headers = { ...baseHeaders, "Content-Length": body.length, ETag: etag };

      const inm = request.headers["if-none-match"];
      if (status === 200 && typeof inm === "string" && inm.split(",").some((tag) => tag.trim() === etag)) {
        response.writeHead(304, { ETag: etag, "Cache-Control": headers["Cache-Control"] });
        response.end();
        return;
      }

      response.writeHead(status, headers);
      if (request.method === "HEAD") {
        response.end();
        return;
      }
      response.end(body);
    }).catch((error) => {
      console.error("[static] Could not serve", filePath, "-", error.message);
      if (!response.writableEnded) response.destroy();
    });

  });
}

function notFoundPage() {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Page not found | ICT Innovation Center</title>
    <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='12' fill='%2314150f'/%3E%3Ctext x='32' y='40' text-anchor='middle' font-family='Arial' font-size='22' font-weight='700' fill='white'%3EICT%3C/text%3E%3C/svg%3E">
    <meta name="robots" content="noindex">
    <style>
      body::before { content: ""; position: fixed; inset: 0; z-index: 2147483647;
        pointer-events: none; background: url("/assets/unn-full-logo.png") center / min(900px, 72vw) auto no-repeat; opacity: .10; }
      * { box-sizing: border-box; }
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
             background: #fff; color: #111; font: 400 15px/1.6 Arial, Helvetica, sans-serif; }
      main { width: min(560px, 100%); }
      .brand { display: inline-flex; align-items: center; gap: 10px; margin-bottom: 42px; text-decoration: none; color: #111; }
      .brand-mark { width: 36px; height: 36px; display: grid; place-items: center; border-radius: 4px; background: #111; color: #fff; font: 700 12px Arial, sans-serif; }
      .brand strong { display: block; font-size: 10px; letter-spacing: 1.2px; }
      .brand small { display: block; color: #555; font-size: 10px; }
      .code { font: 700 11px Arial, sans-serif; letter-spacing: 1.6px; color: #555; }
      h1 { margin: 14px 0 12px; font: 700 clamp(30px, 6vw, 42px)/1.15 Arial, Helvetica, sans-serif; letter-spacing: -1.4px; }
      p { margin: 0 0 28px; color: #333; max-width: 440px; }
      .actions { display: flex; flex-wrap: wrap; gap: 12px; }
      a.button { display: inline-flex; align-items: center; gap: 10px; min-height: 46px; padding: 0 18px;
                 border-radius: 4px; background: #111; color: #fff; font-size: 12px; font-weight: 700; text-decoration: none; }
      a.mail { display: inline-flex; align-items: center; min-height: 46px; color: #111; font-size: 12px;
               font-weight: 700; text-decoration: none; border-bottom: 1px solid #111; }
    </style>
  </head>
  <body>
    <main>
      <a class="brand" href="/">
        <span class="brand-mark" aria-hidden="true">ICT</span>
        <span><strong>ICT INNOVATION CENTER</strong><small>University of Nigeria, Nsukka</small></span>
      </a>
      <p class="code">ERROR 404</p>
      <h1>This page doesn’t exist.</h1>
      <p>The link may be outdated, or the address may have been typed incorrectly. Head back to the homepage and find the team you need.</p>
      <div class="actions">
        <a class="button" href="/">Back to home <span aria-hidden="true">↗</span></a>
      </div>
    </main>
  </body>
</html>`;
}

function sendNotFound(request, response) {
  sendHtml(response, 404, notFoundPage());
}

/* --- Content from the database -------------------------------------------- */

/**
 * The website is a static HTML file, which is what makes it fast and simple.
 * Rather than turn it into a template engine, the CMS keeps its editable
 * values in the database and they are substituted into the file as it is sent.
 *
 * The markup keeps its original text as the default, so the site is still
 * complete and correct if the database is off, unreachable, or empty. The
 * CMS's own labels describe which piece of text each row controls.
 */
// Descriptive CMS wording is not a verified public claim. Keep only the
// official identity eyebrow as a public text slot; unit/course names remain
// functional data below.
const CONTENT_SLOTS = new Set(["hero.eyebrow"]);

const MULTILINE_CONTENT = new Set(["hero.title", "footer.tagline"]);

function setHiddenAttribute(open, hidden) {
  const cleaned = open.replace(/\s+hidden(?=\s|>)/g, "");
  return hidden ? cleaned.replace(/>$/, " hidden>") : cleaned;
}

/** Replace only a marked element, preserving its attributes and escaping the value. */
function replaceContentSlot(html, key, value) {
  const pattern = new RegExp(`(<([a-z][a-z0-9]*)\\b[^>]*\\bdata-content="${key.replace(/\./g, "\\.")}"[^>]*>)([\\s\\S]*?)(<\\/\\2>)`, "gi");
  return html.replace(pattern, (match, open, tag, inner, close) => {
    const text = String(value ?? "");
    const formatted = MULTILINE_CONTENT.has(key) ? multiline(text) : escapeHtml(text);
    const optional = /\bdata-content-optional(?:=|\s|>)/.test(open);
    let attributes = open;
    if (optional) attributes = setHiddenAttribute(attributes, !text.trim());
    if (key === "contact.email") {
      if (!isEmailAddress(text.trim())) return match;
      attributes = attributes.replace(/\s+href="[^"]*"/, ` href="mailto:${escapeHtml(text.trim())}"`);
    }
    if (text.trim() || optional) return `${attributes}${formatted}${close}`;
    return match; // an empty required block restores the static default
  });
}

function revealContentWrapper(html, key, value) {
  const pattern = new RegExp(`(<[^>]*\\bdata-content-optional="${key.replace(/\./g, "\\.")}"[^>]*>)`, "gi");
  return html.replace(pattern, (match) => setHiddenAttribute(match, !String(value ?? "").trim()));
}

/** Text from a textarea: keep the line breaks the editor typed. */
function multiline(value) {
  return escapeHtml(value).replace(/\r?\n/g, "<br>");
}

/** Cache of database content, refreshed on a short timer. */
const contentCache = { values: null, fetchedAt: 0 };
const CONTENT_TTL_MS = 15_000;

async function currentContent() {
  if (!db.dbEnabled()) return null;
  const now = Date.now();
  if (contentCache.values && now - contentCache.fetchedAt < CONTENT_TTL_MS) return contentCache.values;

  // Serve the last known good copy if the database is briefly unavailable.
  try {
    // Only published rows. `listPublishedContent` filters in the query, so an
    // unpublished draft never travels from the database to the web server; the
    // filter below stays as a belt-and-braces check on the shape of the answer.
    const [rows, units, courses] = await Promise.all([
      db.listPublishedContent(),
      db.listUnits(),
      db.listCourses()
    ]);
    const values = new Map();
    for (const row of rows) {
      if (row.published === false) continue;
      values.set(row.key, row.value);
    }
    contentCache.values = { values, units, courses };
    contentCache.fetchedAt = now;
    return contentCache.values;
  } catch (error) {
    console.error("[content] Could not read content from the database:", error.message);
    return contentCache.values;
  }
}

/**
 * The newest modification time of the site's own assets, as a cache stamp.
 *
 * index.html, app.js and styles.css are written together, so one stamp for all
 * three is enough: editing any of them changes every URL and no browser can
 * keep serving a mismatched pair.
 */
function assetStamp() {
  const files = ["app.js", "styles.css"].map((name) => path.join(ROOT, name));
  let newest = 0;
  for (const file of files) {
    try {
      newest = Math.max(newest, fs.statSync(file).mtimeMs);
    } catch {
      // A missing file is not a reason to fail the page.
    }
  }
  return String(Math.round(newest)).slice(-10);
}

async function renderHomePage(html, contentOverride) {
  let out = html;

  // ./app.js?<stamp> — the page and the script it loads can never disagree.
  const stamp = assetStamp();
  out = out.replace(/(src="\.\/app\.js)(?=")/, `$1?v=${stamp}`);
  out = out.replace(/(href="\.\/styles\.css)(?=")/, `$1?v=${stamp}`);

  // The footer's link to the CMS. The markup ships it hidden, so a copy with no
  // CMS_URL never shows a dead link to a developer's laptop; when the address
  // is configured the anchor is pointed at it and revealed. This runs before
  // the content check, so it works with no database as well.
  if (config.cmsUrl) {
    out = out.replace(
      /<a([^>]*\bdata-cms-link\b[^>]*)>/,
      (match, attributes) =>
        `<a${attributes.replace(/\s*hidden\b/, "").replace(/\s*href="[^"]*"/, "")} href="${escapeHtml(config.cmsUrl)}">`
    );
  }

  const content = contentOverride === undefined ? await currentContent() : contentOverride;
  if (!content) return out;
  const { values, units = [], courses = [] } = content;

  for (const key of CONTENT_SLOTS) {
    const value = values.get(key);
    if (value == null) continue;
    out = replaceContentSlot(out, key, value);
    out = revealContentWrapper(out, key, value);
  }

  // Course options contain names only; prices stay out of the public form.
  const publishedCourses = courses.filter((course) => course.published !== false && /^[a-z0-9][a-z0-9_-]{0,40}$/i.test(course.id || "") && String(course.name || "").trim());
  if (courses.length) {
    const select = /(<select\b[^>]*\bid="training-course"[^>]*>)([\s\S]*?)(<\/select>)/i;
    out = out.replace(select, (match, open, options, close) => {
      const placeholder = (options.match(/<option\b[^>]*\bvalue=""[^>]*>[\s\S]*?<\/option>/i) || [""])[0];
      const rendered = publishedCourses.map((course) => `<option value="${escapeHtml(course.id)}">${escapeHtml(course.name)}</option>`).join("\n");
      return `${open}${placeholder}${rendered}${close}`;
    });
  }

  // Unit cards carry data-unit="<id>" in the markup, so an edit in the CMS
  // lands on the right card without the name having to match anything.
  for (const unit of units) {
    const card = findUnitCard(out, unit.id);
    if (!card) continue;
    let updated = card;
    if (unit.published === false) {
      updated = updated.replace(/<article\b[^>]*>/, (open) => setHiddenAttribute(open.replace(/>$/, " data-unit-unpublished>"), true));
    } else {
      updated = updated.replace(/\s+data-unit-unpublished(?:\s|(?=>))/g, " ");
    }
    if (unit.name) updated = updated.replace(/<h3>[\s\S]*?<\/h3>/, `<h3>${escapeHtml(unit.name)}</h3>`);
    if (updated !== card) out = out.replace(card, updated);
  }

  return out;
}

function serveStatic(request, response, pathname) {
  const requestedPath = pathname === "/" || pathname === "" ? "/index.html" : pathname;
  const filePath = path.resolve(ROOT, `.${path.posix.normalize(requestedPath)}`);
  const relativePath = path.relative(ROOT, filePath);

  const outsideRoot = relativePath.startsWith("..") || path.isAbsolute(relativePath);
  if (outsideRoot || !isPublicRequest(relativePath)) {
    sendNotFound(request, response);
    return;
  }

  serveFile(request, response, filePath);
}

/* ==========================================================================
   9. Router and startup
   ========================================================================== */

/* --- Shared guards -------------------------------------------------------- */

function guardSubmit(request, response, limiter = rateLimiter, bucket = "submit") {
  if (!isAllowedOrigin(request)) {
    sendJson(response, 403, { error: "This request was blocked for security reasons." });
    return false;
  }
  const limit = limiter.check(`${bucket}:${clientIp(request)}`);
  if (!limit.allowed) {
    sendJson(
      response,
      429,
      { error: "You have sent several requests in a short time. Please wait a few minutes and try again." },
      { "Retry-After": String(limit.retryAfterSeconds) }
    );
    return false;
  }
  return true;
}

/* -------------------------------------------------------------------------- */
/* Portal sign-in — "who is this?" without them typing an address              */
/* -------------------------------------------------------------------------- */

/*
 * The portal used to ask for a registration number and a name, and there was no
 * way at all for the site to know the visitor's email — a browser does not tell
 * a page that, by design. But unn.edu.ng's mail runs on Google Workspace, so
 * Google can say who the student is: they tap "Continue with Google", pick
 * their account, and come back known.
 *
 * The rules that make this trustworthy rather than decorative:
 *
 *   - only @unn.edu.ng accounts are let in. A personal Gmail is refused: it
 *     proves ownership of an inbox, not that the person is the student.
 *   - the email Google returns must be ON THE ROSTER. Signing in as
 *     someone@unn.edu.ng who the register has never heard of gets them nowhere.
 *   - the flow uses PKCE, a random `state`, and a `nonce`. Without them,
 *     someone could feed this server a code meant for another site, or replay
 *     a callback, and the session would believe whatever came back.
 *   - the session is a signed HttpOnly cookie. Nothing on the page can read it,
 *     so a script injected into the page cannot steal it.
 *
 * With no GOOGLE_CLIENT_ID the old registration-number flow stands, untouched.
 */

const GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_ENDPOINT = "https://openidconnect.googleapis.com/v1/userinfo";
const GOOGLE_SCOPES = "openid email profile";

/** Is Google sign-in configured at all? */
function googleSignInConfigured() {
  return Boolean(config.googleClientId && config.googleClientSecret);
}

/** Where Google should send the browser back to. */
function googleRedirect() {
  if (config.googleRedirectUri) return config.googleRedirectUri;
  // Sensible default for local work; in production set GOOGLE_REDIRECT_URI so
  // it matches what was registered in the Google Cloud console exactly.
  return `http://localhost:${config.port}/api/portal/auth/google/callback`;
}

/** Short-lived per-attempt secrets: state, PKCE verifier, nonce. */
const googleAuthAttempts = new Map();
const GOOGLE_AUTH_TTL_MS = 10 * 60 * 1000;

function rememberAuthAttempt(state, attempt) {
  const now = Date.now();
  for (const [key, entry] of googleAuthAttempts) {
    if (entry.expiresAt <= now) googleAuthAttempts.delete(key);
  }
  googleAuthAttempts.set(state, { ...attempt, expiresAt: now + GOOGLE_AUTH_TTL_MS });
}

function takeAuthAttempt(state) {
  const entry = googleAuthAttempts.get(state);
  googleAuthAttempts.delete(state);
  if (!entry || entry.expiresAt <= Date.now()) return null;
  return entry;
}

/** base64url, the encoding OAuth wants for PKCE. */
function base64url(buffer) {
  return Buffer.from(buffer).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * A signed session cookie: "email.expiry.signature".
 *
 * Not a JWT — there is no need for one header, and a plain signed string is
 * easier to read when something goes wrong. The signature is HMAC-SHA256 over
 * the exact text, so the email and expiry cannot be edited without the secret.
 */
function signSessionValue(email) {
  const expiresAt = Date.now() + PORTAL_SESSION_TTL_MS;
  // A pipe, not a dot: an email address contains dots, and splitting on them
  // turned every real address into the wrong number of parts.
  const payload = `${email}|${expiresAt}`;
  const signature = nodeCrypto.createHmac("sha256", sessionSecret()).update(payload).digest("hex");
  return `${payload}|${signature}`;
}

function readSessionCookie(request) {
  const header = request.headers.cookie || "";
  const match = header.match(new RegExp(`(?:^|;\\s*)${PORTAL_SESSION_COOKIE}=([^;]+)`));
  if (!match) return null;
  let raw;
  try { raw = decodeURIComponent(match[1]); } catch { return null; }
  const parts = raw.split("|");
  if (parts.length !== 3) return null;
  const [email, expiry, signature] = parts;
  const expected = nodeCrypto.createHmac("sha256", sessionSecret()).update(`${email}|${expiry}`).digest("hex");
  // Compare byte lengths as well: a forged multibyte cookie can have the
  // same JavaScript string length without being a valid signature.
  const actualBytes = Buffer.from(signature, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  const same = actualBytes.length === expectedBytes.length && nodeCrypto.timingSafeEqual(actualBytes, expectedBytes);
  if (!same) return null;
  if (!Number(expiry) || Number(expiry) < Date.now()) return null;
  return { email };
}

const PORTAL_SESSION_COOKIE = "ict_portal_session";
const PORTAL_SESSION_TTL_MS = 60 * 60 * 1000; // one hour: long enough to file a ticket

/** The signing secret. Derived from the bridge token so nothing new is needed. */
const ephemeralPortalSecret = nodeCrypto.randomBytes(32).toString("hex");
function sessionSecret() {
  // A public fallback string lets anyone forge Google/face cookies. If no
  // bridge secret is configured, use a random per-process key instead: secure
  // but all sessions end on restart, which is safer than an impersonation.
  return config.bridgeToken || ephemeralPortalSecret;
}

/** The student signed in on this request, if any. */
function signedInStudent(request) {
  const session = readSessionCookie(request);
  if (!session) return null;
  return { email: session.email, student: findStudentByEmail(session.email) };
}

function normalizeEmailForLookup(email) {
  return String(email || "").trim().toLowerCase();
}

/** Only a valid student address on the university domain is eligible. */
function emailDomainAllowed(email) {
  const normalized = String(email || "").trim().toLowerCase();
  return isEmailAddress(normalized) && /^[a-z0-9._%+-]+@unn\.edu\.ng$/.test(normalized);
}

/** Step one: send the browser to Google. */
function handlePortalAuthStart(request, response) {
  if (!googleSignInConfigured()) {
    response.writeHead(302, { Location: "/?page=portal&signin=unavailable" });
    response.end();
    return;
  }

  const state = nodeCrypto.randomBytes(24).toString("hex");
  const nonce = nodeCrypto.randomBytes(24).toString("hex");
  const verifier = base64url(nodeCrypto.randomBytes(32));
  const challenge = base64url(nodeCrypto.createHash("sha256").update(verifier).digest());
  rememberAuthAttempt(state, { verifier, nonce });

  const params = new URLSearchParams({
    client_id: config.googleClientId,
    redirect_uri: googleRedirect(),
    response_type: "code",
    scope: GOOGLE_SCOPES,
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: "S256",
    // Ask for an account that belongs to the university, not a personal one.
    hd: config.googleAllowedDomain,
    prompt: "select_account"
  });

  response.writeHead(302, { Location: `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}` });
  response.end();
}

/** Step two: Google sends the browser back with a code. */
async function handlePortalAuthCallback(request, response) {
  const url = new URL(request.url, "http://localhost");
  const code = url.searchParams.get("code") || "";
  const state = url.searchParams.get("state") || "";
  const error = url.searchParams.get("error") || "";

  const fail = (reason) => {
    response.writeHead(302, { Location: `/?page=portal&signin=${encodeURIComponent(reason)}` });
    response.end();
  };

  // The student pressed "Cancel" at Google, or Google refused.
  if (error) return fail(error === "access_denied" ? "cancelled" : "failed");

  const attempt = takeAuthAttempt(state);
  if (!attempt || !code) return fail("failed");

  let tokens;
  try {
    const body = new URLSearchParams({
      code,
      client_id: config.googleClientId,
      client_secret: config.googleClientSecret,
      redirect_uri: googleRedirect(),
      grant_type: "authorization_code",
      code_verifier: attempt.verifier
    });
    const tokenResponse = await fetch(GOOGLE_TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(12_000)
    });
    tokens = await tokenResponse.json().catch(() => ({}));
    if (!tokenResponse.ok || !tokens.id_token) return fail("failed");
  } catch {
    return fail("failed");
  }

  // The id_token came straight from Google over TLS in this very exchange, so
  // its claims are read from the payload. The signature check needs Google's
  // rotating keys; this path does not, and must not be changed to accept a
  // token that did not just arrive here.
  let claims;
  try {
    const payloadPart = String(tokens.id_token).split(".")[1] || "";
    claims = JSON.parse(Buffer.from(payloadPart.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
  } catch {
    return fail("failed");
  }

  const email = normalizeEmailForLookup(claims.email);
  if (!email) return fail("failed");
  if (claims.email_verified === false) return fail("unverified");
  if (claims.nonce !== attempt.nonce) return fail("failed");

  // A Google account outside the university domain is not a student.
  if (!emailDomainAllowed(email)) return fail("domain");

  // A first sign-in may not match yet: the roster came from a form that never
  // asked for an email. That is a claim to be completed, not a refusal.
  const student = findStudentByEmail(email);
  if (!student) return fail("notonroster");

  response.writeHead(302, {
    Location: "/?page=portal&signin=ok",
    "Set-Cookie": `${PORTAL_SESSION_COOKIE}=${encodeURIComponent(signSessionValue(email))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(PORTAL_SESSION_TTL_MS / 1000)}${config.isProduction ? "; Secure" : ""}`
  });
  response.end();
}

/** Who is signed in, if anyone — the browser asks this on load. */
function handlePortalSession(request, response) {
  if (!googleSignInConfigured()) {
    sendJson(response, 200, { configured: false, signedIn: false });
    return;
  }
  const session = signedInStudent(request);
  if (!session) {
    sendJson(response, 200, { configured: true, signedIn: false });
    return;
  }
  // Signed in but not yet matched to a record: report the address so the page
  // can ask for the registration number once instead of starting over.
  sendJson(response, 200, {
    configured: true,
    signedIn: true,
    email: session.email,
    student: session.student ? publicStudent(session.student) : null,
    faceVerified: Boolean(session.student && portalFace.verified(request, session.student))
  });
}

/** Signing out clears the cookie. */
function handlePortalSignOut(request, response) {
  response.writeHead(200, {
    "Content-Type": "application/json",
    "Set-Cookie": `${PORTAL_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`
  });
  response.end(JSON.stringify({ ok: true }));
}



/* --- Original contact / unit requests ------------------------------------- */

async function handleRequestEndpoint(request, response, route) {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed." }, { Allow: "POST" });
    return;
  }
  if (!guardSubmit(request, response)) return;

  let payload;
  try {
    payload = await readJsonBody(request);
  } catch (error) {
    sendJson(response, error.status || 400, { error: error.message || "Please submit a valid request." });
    return;
  }

  const normalized = normalizePayload(payload);
  const validationError =
    route === "meeting" ? validateMeeting(normalized) : validateServiceRequest(normalized);

  if (validationError) {
    sendJson(response, 400, { error: validationError });
    return;
  }

  const now = new Date();
  const message = route === "meeting" ? meetingMessage(normalized, now) : serviceMessage(normalized, now);

  let result;
  try {
    result = await deliver(message, normalized);
  } catch (error) {
    console.error("[api] delivery crashed:", error.message);
    sendJson(response, 500, { error: "Your request could not be processed. Please try again later." });
    return;
  }

  if (!result.ok) {
    sendJson(response, result.status || 502, { error: result.error });
    return;
  }

  sendJson(response, 200, { message: "Request sent.", channel: result.channel, reference: result.id || null });
}

/* --- Portal: identify ----------------------------------------------------- */

/* --- Linking a Google account to a roster record -------------------------- */

/*
 * The Google Form the register was built from never asked for an email — only a
 * phone number. So every roster record has an empty email, and "the signed-in
 * address must be on the record" can never pass on its own.
 *
 * The fix is a one-time claim: a student signs in with Google, then proves who
 * they are once (registration number + name, the same check the manual form
 * uses), and that address is attached to the record. After that, every visit is
 * a single tap and no typing at all.
 *
 * It is stored as a separate small file rather than written back into the
 * roster export, because the roster is regenerated from the form every time
 * responses are re-imported — a claim written there would be silently wiped.
 */

const studentEmailLinksFile = path.join(portalDir, "student-emails.ndjson");
const studentEmailLinks = new Map(); // registrationNumber -> { email, linkedAt }

for (const line of readJsonLines(studentEmailLinksFile)) {
  const key = normalizeRegistrationNumber(line.registrationNumber);
  if (key && line.email) studentEmailLinks.set(key, { email: String(line.email).toLowerCase(), linkedAt: line.linkedAt || "" });
}

function rememberStudentEmail(registrationNumber, email) {
  const key = normalizeRegistrationNumber(registrationNumber);
  if (!key || !email) return;
  const entry = { registrationNumber, email: String(email).toLowerCase(), linkedAt: new Date().toISOString() };
  studentEmailLinks.set(key, { email: entry.email, linkedAt: entry.linkedAt });
  appendJsonLine(studentEmailLinksFile, entry);
}

/**
 * The address a student has already proven is theirs, if any.
 *
 * Falls back through three places, in order: what was claimed here, the roster's
 * own email column, and nothing.
 */
/** Every record whose email we know — the roster column plus claimed links. */
function findStudentByEmail(email) {
  const wanted = normalizeEmailForLookup(email);
  if (!wanted) return null;
  for (const student of studentRecords.values()) {
    if (studentEmailFor(student) === wanted) return student;
  }
  return null;
}

function studentEmailFor(record) {
  if (!record) return "";
  if (record.synthetic) return String(record.email || "").trim().toLowerCase();
  // Any explicit register address beats a claim left over from an older
  // roster. A non-UNN address is never eligible; the student must apply through
  // the Website Unit rather than becoming eligible through a historical claim.
  if (record.email) return normalizeEmailForLookup(record.email);
  const claimed = studentEmailLinks.get(normalizeRegistrationNumber(record.registrationNumber));
  return String((claimed && claimed.email) || "").trim().toLowerCase();
}

const facePoseLimiter = createLimiter({ windowMs: 10 * 60 * 1000, max: 120 });
const portalFace = createPortalFace({
  root: ROOT,
  secret: sessionSecret,
  isProduction: () => config.isProduction,
  googleConfigured: googleSignInConfigured,
  readGoogleEmail: (request) => {
    const session = readSessionCookie(request);
    return session ? normalizeEmailForLookup(session.email) : "";
  },
  emailAllowed: emailDomainAllowed,
  findStudent,
  normalizeReg: normalizeRegistrationNumber,
  guard: (request, response, bucket) => guardSubmit(request, response,
    bucket === "face-pose" ? facePoseLimiter : lookupLimiter, bucket),
  readBody: readJsonBody,
  reply: sendJson,
  studentEmail: studentEmailFor
});

async function handlePortalLookup(request, response) {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed." }, { Allow: "POST" });
    return;
  }
  if (!guardSubmit(request, response, lookupLimiter, "lookup")) return;

  let payload;
  try {
    payload = await readJsonBody(request);
  } catch (error) {
    sendJson(response, error.status || 400, { error: error.message || "Please submit a valid request." });
    return;
  }

  const registrationNumber = typeof payload.registrationNumber === "string" ? payload.registrationNumber.trim() : "";
  const name = typeof payload.name === "string" ? payload.name.trim() : "";

  if (!registrationNumber) {
    sendJson(response, 400, { error: "Enter your registration number to continue." });
    return;
  }
  if (registrationNumber.length > 24) {
    sendJson(response, 400, { error: "That registration number is too long. Check the number and try again." });
    return;
  }
  if (name.length < 2) {
    sendJson(response, 400, { error: "Enter your full name exactly as the university has it." });
    return;
  }
  if (name.length > 120) {
    sendJson(response, 400, { error: "That name is too long. Check the spelling and try again." });
    return;
  }

  const result = findStudent(registrationNumber, name);

  if (result.status === "not-found") {
    sendJson(response, 404, {
      code: "NOT_FOUND",
      error:
        "We couldn’t find a student with that registration number. Check the number, then try again."
    });
    return;
  }

  if (result.status === "mismatch") {
    // Deliberately does not reveal the name on record.
    sendJson(response, 409, {
      code: "NAME_MISMATCH",
      error:
        "That name does not correspond with the name attached to this registration number. Check the spelling of your full name."
    });
    return;
  }

  const student = result.student;
  sendJson(response, 200, {
    student: publicStudent(student),
    recordSource: student.ownerRecord ? "private owner record" : studentDirectory.source,
    issues: PORTAL_ISSUES.map(publicIssue),
    faceVerified: portalFace.verified(request, student)
  });
}

/**
 * Link a Google address to a roster record, once.
 *
 * The register was built from a Google Form that never asked for an email, so
 * no record has one. Until a student claims theirs, signing in cannot say who
 * they are. This is that claim: they are already signed in (so the address is
 * proven), they give their registration number and name, and the two are tied
 * together for good.
 *
 * The checks are the same ones the manual form uses, and the same refusal
 * wording — deliberately, so a wrong guess reveals nothing extra.
 */
async function handlePortalClaimEmail(request, response) {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed." }, { Allow: "POST" });
    return;
  }
  if (!googleSignInConfigured()) {
    sendJson(response, 404, { error: "Google sign-in is not set up on this server." });
    return;
  }
  const session = readSessionCookie(request);
  if (!session) {
    sendJson(response, 401, { error: "Sign in with your UNN Google account first." });
    return;
  }
  if (!emailDomainAllowed(session.email)) {
    sendJson(response, 403, { error: "That account is not a @unn.edu.ng address." });
    return;
  }

  let payload;
  try {
    payload = await readJsonBody(request);
  } catch (error) {
    sendJson(response, error.status || 400, { error: error.message || "Please send valid JSON." });
    return;
  }

  const registrationNumber = String(payload.registrationNumber || "").trim();
  const name = String(payload.name || "").trim();
  const result = findStudent(registrationNumber, name);
  if (result.status === "missing") {
    sendJson(response, 400, { error: "Enter your registration number to continue." });
    return;
  }
  if (result.status === "not-found") {
    sendJson(response, 404, {
      code: "NOT_FOUND",
      error: "We couldn’t find a student with that registration number. Check the number, then try again."
    });
    return;
  }
  if (result.status === "mismatch") {
    sendJson(response, 409, {
      code: "NAME_MISMATCH",
      error: "That name does not correspond with the name attached to this registration number. Check the spelling of your full name."
    });
    return;
  }

  const student = result.student;
  if (student.synthetic) {
    sendJson(response, 403, { code: "TEST_RECORD", error: "This is a test record, not a verified student. Request student registration to continue." });
    return;
  }
  const existing = studentEmailFor(student);
  if (!existing || !emailDomainAllowed(existing)) {
    sendJson(response, 403, { code: "REGISTER_FIRST", error: "Your university email must be verified and added to the roster first." });
    return;
  }
  if (existing !== normalizeEmailForLookup(session.email)) {
    // Someone else already claimed this record. Refuse rather than overwrite:
    // an account takeover is exactly what this line prevents.
    sendJson(response, 409, {
      code: "ALREADY_LINKED",
      error: "That registration number is already linked to a different Google account."
    });
    return;
  }

  sendJson(response, 200, {
    ok: true,
    email: session.email,
    student: publicStudent(student)
  });
}

/* --- Portal: pending registration for unverified email records ----------- */
const portalRegistrationFile = path.join(portalDir, "registration-requests.ndjson");
const portalRegistrations = new Map();
for (const entry of readJsonLines(portalRegistrationFile)) {
  if (entry && typeof entry.id === "string") portalRegistrations.set(entry.id, entry);
}

function persistPortalRegistration(entry) {
  portalRegistrations.set(entry.id, entry);
  appendJsonLine(portalRegistrationFile, entry);
  mirrorToDatabase({ id: entry.id, kind: "portal-registration", desk: "portal", status: entry.status === "pending" ? "new" : entry.status,
    payload: { fullName: entry.fullName, registrationNumber: entry.registrationNumber,
      department: entry.department || "", faculty: entry.faculty || "", requestedEmail: entry.requestedEmail,
      title: "Student registration review", messages: entry.messages || [] },
    note: entry.note || "Pending staff identity check. This request does not enable complaints or send email." });
}

async function handlePortalRegistration(request, response) {
  if (request.method !== "POST") return sendJson(response, 405, { error: "Method not allowed." });
  if (!guardSubmit(request, response, lookupLimiter, "registration")) return;
  let body;
  try { body = await readJsonBody(request); }
  catch (error) { return sendJson(response, error.status || 400, { error: error.message }); }
  const found = findStudent(body.registrationNumber, body.name);
  if (found.status !== "ok") return sendJson(response, 403, { error: "Check your name and registration number, then try again." });
  if (found.student.synthetic) {
    return sendJson(response, 403, {
      code: "TEST_RECORD",
      error: "This is a synthetic sample record, not the UNN register. A verified student record is required."
    });
  }
  const email = normalizeEmailForLookup(body.email);
  if (!emailDomainAllowed(email)) {
    return sendJson(response, 400, {
      code: "UNN_EMAIL_REQUIRED",
      error: "Use a valid @unn.edu.ng address. Personal and external email addresses are not accepted. If you need a university email, apply through the Website Unit."
    });
  }
  if (portalFace.eligibleEmail(found.student)) return sendJson(response, 409, { error: "This record already has a university email. Sign in and complete the face check instead." });
  const entry = {
    id: `ICT-PR-${Date.now()}-${nodeCrypto.randomBytes(4).toString("hex")}`,
    registrationNumber: found.student.registrationNumber,
    fullName: found.student.fullName,
    department: found.student.department,
    faculty: found.student.faculty,
    requestedEmail: email,
    createdAt: new Date().toISOString(), status: "pending", messages: []
  };
  persistPortalRegistration(entry);
  sendJson(response, 201, { id: entry.id, status: "pending", message: "Registration requested. Staff will review your record. You cannot submit a complaint until your student record is verified." });
}

/* --- Portal: issues ------------------------------------------------------- */

function handlePortalIssues(request, response) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    sendJson(response, 405, { error: "Method not allowed." }, { Allow: "GET, HEAD" });
    return;
  }
  sendJson(response, 200, {
    issues: PORTAL_ISSUES.map(publicIssue)
  });
}

async function handlePortalTicketCreate(request, response) {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed." }, { Allow: "POST" });
    return;
  }
  if (!guardSubmit(request, response, lookupLimiter, "ticket")) return;

  let payload;
  try {
    payload = await readJsonBody(request);
  } catch (error) {
    sendJson(response, error.status || 400, { error: error.message || "Please submit a valid request." });
    return;
  }

  const lookup = findStudent(payload.registrationNumber, payload.name);
  if (lookup.status !== "ok") {
    sendJson(response, 404, { error: "We couldn’t match those details to a student record. Start again from step one." });
    return;
  }

  // Identity and face verification are still required before a report is accepted.
  const verifiedEmail = portalFace.eligibleEmail(lookup.student);
  if (!verifiedEmail) {
    sendJson(response, 403, { code: "REGISTER_FIRST", error: "A valid @unn.edu.ng address is required. If you do not have one, apply through the Website Unit before submitting a Portal request." });
    return;
  }
  if (!portalFace.verified(request, lookup.student)) {
    sendJson(response, 403, { code: "FACE_REQUIRED", error: "Complete the face check before submitting your request." });
    return;
  }

  const issue = issuesById.get(String(payload.issueId || ""));
  if (!issue) {
    sendJson(response, 400, { error: "Choose a valid portal issue." });
    return;
  }

  const description = typeof payload.description === "string" ? payload.description.trim() : "";
  if (description.length < 15) {
    sendJson(response, 400, {
      error: "Please describe the problem in a little more detail (at least 15 characters)."
    });
    return;
  }
  if (description.length > 3000) {
    sendJson(response, 400, { error: "That description is too long. Please keep it under 3000 characters." });
    return;
  }

  try {
    const ticket = {
      id: await nextUniqueTicketId(),
      createdAt: new Date().toISOString(),
      student: {
        fullName: lookup.student.fullName,
        registrationNumber: lookup.student.registrationNumber,
        department: lookup.student.department,
        faculty: lookup.student.faculty,
        programme: lookup.student.programme,
        level: lookup.student.level,
        gender: lookup.student.gender,
        phone: lookup.student.phone,
        email: verifiedEmail
      },
      issue: { id: issue.id, label: issue.label },
      description,
      status: "open",
      outcome: null,
      resolvedAt: null,
      summonedAt: null,
      note: "",
      messages: []
    };

    persistTicket(ticket);
    console.log(`[portal] Ticket ${ticket.id} created for ${ticket.student.registrationNumber} (${issue.label})`);

    // Staff notification only. The ticket is already submitted.
    const message = portalTicketMessage(ticket);
    deliver(message, { ticketId: ticket.id }).catch((error) =>
      console.error("[portal] Could not email the desk:", error.message)
    );
    notifyStaff();

    sendJson(response, 201, { ticket: publicTicket(ticket) });
  } catch (error) {
    console.error("[portal] Could not create ticket:", error.message);
    sendJson(response, error.status || 500, { error: error.message || "Your request could not be submitted. Please try again." });
  }
}

function publicTicket(ticket) {
  return {
    id: ticket.id,
    status: ticket.status,
    createdAt: ticket.createdAt,
    issueLabel: ticket.issue.label,
    studentEmail: ticket.student.email
  };
}

/* --- Meetings: booking and availability ----------------------------------- */

function handleMeetingAvailability(request, response) {
  if (request.method !== "GET") {
    sendJson(response, 405, { error: "Method not allowed." }, { Allow: "GET" });
    return;
  }

  const query = new URL(request.url, siteOrigin(request)).searchParams;
  const meetingType = query.get("type") === "outside" ? "outside" : "facility";
  const venue = String(query.get("venue") || "").trim();
  const days = Math.min(Math.max(Number(query.get("days")) || 42, 1), 120);
  const from = isValidDateString(query.get("from")) && query.get("from") >= centerToday()
    ? query.get("from")
    : centerToday();

  sendJson(response, 200, meetingAvailability(meetingType, from, days, venue));
}

async function handleMeetingCreate(request, response) {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed." }, { Allow: "POST" });
    return;
  }
  if (!guardSubmit(request, response)) return;

  let payload;
  try {
    payload = await readJsonBody(request);
  } catch (error) {
    sendJson(response, error.status || 400, { error: error.message || "Please submit a valid request." });
    return;
  }

  const error = validateMeetingBooking(payload);
  if (error) {
    sendJson(response, 400, { error });
    return;
  }

  const value = normalizePayload(payload);
  const block = MEETING_BLOCKS[value.meetingType];
  // The frame the visitor asked for, as two minutes-after-midnight numbers.
  // `bookingFrame` re-reads it the same way validation did, so the stored block
  // is exactly the one that was checked.
  const frame = bookingFrame(value);
  const frameLabel = rangeLabel(frame.start, frame.end);
  // Which room the booking holds. A facility request names it; an outside
  // meeting uses the pseudo-room "offsite".
  const venue = block.venues.length ? value.venue : "offsite";
  // Keep the internal room label for persistence and staff booking records;
  // public conflict messages use neutral wording instead.
  const roomName = venueLabel(venue);

  // A programme can run for several days, so every day is checked before
  // anything is written: a clash on the fourth day must stop the whole request,
  // not half-book it.
  const dayFrames = requestedDays(value, frame) || [{ date: value.date, start: frame.start, end: frame.end }];
  for (const day of dayFrames) {
    if (!zoomRoomBusy(day.date, day.start, day.end, null, venue)) continue;
    const taken = activeMeetings()
      .filter((meeting) => venueOf(meeting) === venue)
      .flatMap((meeting) =>
        meetingDays(meeting)
          .filter((entry) => entry.date === day.date && entry.startMinutes !== null && entry.endMinutes !== null)
          .map((entry) => rangeLabel(entry.startMinutes, entry.endMinutes))
      );
    const dayLabelText = dayFrames.length > 1 ? ` on ${longDate(day.date)}` : "";
    sendJson(response, 409, {
      code: "SLOT_TAKEN",
      error: `The selected venue is already booked${
        taken.length ? ` (${taken.join(", ")})` : ""
      }, so ${rangeLabel(day.start, day.end)}${dayLabelText} is not free. Try another time or venue.`
    });
    return;
  }

  // Every booking, including an outside one, starts in the staff review
  // queue. `pending` is the website's internal name for the CMS's `new` state.
  // Staff approve before Zoom or any client link is produced.
  const meeting = {
    id: await nextUniqueMeetingId(),
    status: "pending",
    createdAt: new Date().toISOString(),
    meetingType: value.meetingType,
    // Which room this holds. The calendar, the clash check and the CMS all read
    // it, so it is stored with the booking rather than inferred later.
    venue,
    date: value.date,
    time: value.time,
    endTime: value.endTime || "",
    // Kept as numbers too, so the clash check never has to re-parse a string.
    startMinutes: frame.start,
    endMinutes: frame.end,
    // Every day the booking covers, each with its own frame and — once the
    // booking is accepted — its own Zoom room. `date`/`time`/`endTime` above stay
    // as the first day, so everything that reads a booking the old way still
    // finds a date on it.
    days: dayFrames.map((day) => ({
      date: day.date,
      time: clockLabel24(day.start),
      endTime: clockLabel24(day.end),
      startMinutes: day.start,
      endMinutes: day.end,
      zoom: null
    })),
    // Reserved when the officer accepts, never before.
    room: roomName,
    zoomRoom: roomName,
    zoomAccount: config.zoomAccount,
    zoomLink: "",
    zoomReservedAt: null,
    durationHours: Math.round(((frame.end - frame.start) / 60) * 10) / 10,
    name: value.name.trim(),
    gender: value.gender,
    phone: value.phone.trim(),
    email: value.email.trim(),
    department: value.department.trim(),
    location: value.meetingType === "outside" ? value.location.trim() : "",
    description: value.description.trim(),
    note: "",
    decidedAt: null,
    emailedAt: null
  };


  persistMeeting(meeting);
  console.log(
    `[meetings] ${meeting.id} booked: ${meeting.meetingType} ${meeting.date} ${frameLabel} (${meeting.name})`
  );

  // No email here any more. The booking is mirrored as a new CMS request for
  // staff review; the director approves it before the Innovation Unit accepts
  // it. Only the Unit sends the client the eventual Zoom link.
  //
  // The stream itself is not desk-authenticated, so it only carries a nudge.
  // Officers refetch through the cookie-protected endpoint to see the booking.
  notifyStaff();

  sendJson(response, 201, { meeting: meetingSummary(meeting), channel: null });
}

/* --- Accepting and declining a booking ------------------------------------
 *
 * The officer works in the CMS, a different application. Two routes close the
 * gap without breaking the split:
 *
 *   POST /api/meetings/:id/decide   called by the CMS, authenticated with the
 *                                   shared INTERNAL_BRIDGE_TOKEN
 *   GET  /api/meetings/:id          read back by the CMS to show the outcome
 *
 * Accepting is the only place a Zoom meeting is created. It runs here because
 * this process holds the Zoom credentials and the mail transport; the CMS only
 * asks and reports what came back.
 */

/**
 * Compare two strings without letting the time taken reveal where they first
 * differ. Used for the bridge token, which is the only thing standing between
 * the CMS and the website's Zoom and mail credentials.
 */
function constantTimeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return nodeCrypto.timingSafeEqual(left, right);
}

/** Is this call from the CMS, and may it act? Constant-time on the token. */
function bridgeAuthorised(request) {
  if (!config.bridgeToken) return false;
  const header = String(request.headers.authorization || "");
  if (!header.startsWith("Bearer ")) return false;
  return constantTimeEqual(header.slice(7), config.bridgeToken);
}

function findMeeting(id) {
  return meetings.find((entry) => entry.id === id) || null;
}

/**
 * Reserve the block and put the meeting on Zoom.
 *
 * The room is held even when Zoom refuses: the officer accepted the booking
 * and the client is coming. What must not happen is the client being told a
 * Zoom link exists when it does not, so a refusal is recorded on the booking
 * and returned to the caller to show.
 */
/**
 * Step 1 — the director approves.
 *
 * Every booking arrives as "pending" and lands in the director's dashboard.
 * Nothing reaches the Innovation Unit until the director has said yes, so a
 * unit officer never sees a request the Center has not agreed to host.
 *
 * Approving holds nothing and calls nothing: it only moves the request along.
 * The calendar slot is held provisionally from submission; this step does not
 * touch Zoom. The unit officer accepts to create the meeting and commit it.
 */
async function approveMeeting(meeting, { note = "", author = "cms" } = {}) {
  if (meeting.status === "approved") {
    return { ok: false, status: 409, error: "The director has already approved this request." };
  }
  if (meeting.status !== "pending") {
    return {
      ok: false,
      status: 409,
      error: `That booking is ${meeting.status}, so there is nothing to approve. Only a new request can be approved.`
    };
  }

  meeting.status = "approved";
  meeting.approvedAt = new Date().toISOString();
  meeting.approvedBy = author;
  if (note) meeting.approvalNote = note;
  persistMeeting(meeting);

  notifyStaff();
  console.log(`[meetings] ${meeting.id} approved by ${author} — sent to the Innovation Unit`);

  return {
    ok: true,
    meeting: meetingSummary(meeting),
    // Approval is silent by design: the client hears from the Center once the
    // meeting is actually arranged, not twice.
    emailed: false
  };
}

/**
 * Step 2 — the Innovation officer accepts, and Zoom is called.
 *
 * This is the only place a Zoom meeting is created. The link comes back to
 * this server and is stored on the booking; it is deliberately NOT sent to the
 * client yet. The officer decides when to send it, so a meeting can be
 * rearranged before the client ever sees a link.
 */
async function acceptMeeting(meeting, { officerNote = "", author = "cms" } = {}) {
  if (meeting.status === "sent" || (meeting.status === "accepted" && bookingZoomReady(meeting))) {
    return { ok: false, status: 409, error: "That booking has already been accepted and its Zoom links are ready." };
  }
  if (meeting.status === "pending") {
    return {
      ok: false,
      status: 409,
      error: "The director has not approved this request yet. It cannot be accepted until it reaches the Innovation Unit."
    };
  }
  if (meeting.status === "declined") {
    return { ok: false, status: 409, error: "That booking was declined." };
  }
  if (!["approved", "accepted"].includes(meeting.status)) {
    return { ok: false, status: 409, error: "This booking is not ready for acceptance. Complete the staff review first." };
  }

  // Someone else may have taken a day while the request sat in the queue. Every
  // day is checked, because accepting half a programme is worse than refusing it.
  const room = venueLabel(venueOf(meeting));
  // The booking's own day objects, not copies: each day is given its Zoom room
  // here, and a copy would keep the room only until this function returned.
  const days = Array.isArray(meeting.days) && meeting.days.length
    ? meeting.days
    : (meeting.days = meetingDays(meeting));
  for (const day of days) {
    if (!zoomRoomBusy(day.date, day.startMinutes, day.endMinutes, meeting.id, venueOf(meeting))) continue;
    return {
      ok: false,
      status: 409,
      error: `The ${room} is already held for ${
        days.length > 1 ? `${clockTimeLabel(day.startMinutes)} – ${clockTimeLabel(day.endMinutes)} on ${longDate(day.date)}` : bookingRangeLabel(meeting)
      }. Ask the director to decline that booking, or ask the client to move.`
    };
  }

  reserveZoomRoom(meeting);

  /*
   * One Zoom meeting per day.
   *
   * A programme that runs from Tuesday to Friday needs four rooms, not one
   * link that starts on Tuesday and is useless by Wednesday. Each day is asked
   * for separately and recorded on that day, so a failure on one day does not
   * hide the rooms that were created for the others.
   */
  const zoomResults = [];
  if (zoomConfigured()) {
    for (const day of days) {
      if (dayHasZoom(day)) { zoomResults.push(day.zoom); continue; }
      const one = await createZoomMeeting(meeting, day);
      const record = {
        date: day.date,
        meetingId: one.ok && one.meeting ? one.meeting.id || "" : "",
        joinUrl: one.ok && one.meeting ? one.meeting.joinUrl || "" : "",
        startUrl: one.ok && one.meeting ? one.meeting.startUrl || "" : "",
        password: one.ok && one.meeting ? one.meeting.password || "" : "",
        hostEmail: one.ok && one.meeting ? one.meeting.hostEmail || "" : "",
        // What Zoom says it scheduled, which is the only proof the room is on
        // the right date: the officer can compare it against the day in the row.
        startTime: one.ok && one.meeting ? one.meeting.startTime || "" : "",
        durationMinutes: one.ok && one.meeting ? one.meeting.duration || 0 : 0,
        createdAt: one.ok && one.meeting ? one.meeting.createdAt || new Date().toISOString() : null,
        error: one.ok ? "" : one.reason || "Zoom did not create the meeting."
      };
      day.zoom = record;
      zoomResults.push(record);
    }
  } else {
    for (const day of days) {
      if (dayHasZoom(day)) { zoomResults.push(day.zoom); continue; }
      day.zoom = { date: day.date, meetingId: "", joinUrl: "", error: zoomStatus().reason };
      zoomResults.push(day.zoom);
    }
  }

  // The booking's headline Zoom fields describe its first day, so everything
  // that reads a booking the old way still finds a working link; the full set
  // lives on the days themselves.
  const firstDay = days[0];
  const firstZoom = firstDay && firstDay.zoom ? firstDay.zoom : null;
  if (firstZoom && firstZoom.meetingId) {
    meeting.zoomMeeting = {
      id: firstZoom.meetingId,
      joinUrl: firstZoom.joinUrl,
      startUrl: firstZoom.startUrl,
      password: firstZoom.password,
      hostEmail: firstZoom.hostEmail,
      createdAt: firstZoom.createdAt
    };
    meeting.zoomJoinUrl = firstZoom.joinUrl || "";
  }
  const failed = zoomResults.filter((entry) => !entry.meetingId || !entry.joinUrl || entry.error);
  meeting.zoomError = failed.length
    ? failed.map((entry) => `${longDate(entry.date)}: ${entry.error}`).join(" · ")
    : "";
  meeting.zoomLink = meeting.zoomJoinUrl || zoomJoinLink(meeting) || "";

  meeting.status = "accepted";
  meeting.acceptedAt = new Date().toISOString();
  meeting.acceptedBy = author;
  meeting.decidedAt = meeting.decidedAt || new Date().toISOString();
  meeting.decidedBy = author;
  if (officerNote) meeting.note = officerNote;
  persistMeeting(meeting);

  const summary = meetingSummary(meeting);
  notifyStaff();
  const host = (summary.zoomHostEmail || "").toLowerCase();
  const wanted = String(config.zoomAccount || "").toLowerCase();
  const wrongHost = Boolean(host && wanted && host !== wanted);
  console.log(
    `[meetings] ${meeting.id} accepted by ${author} — zoom ${summary.zoomStatus}${
      summary.zoomMeetingId ? ` ${summary.zoomMeetingId}` : ""
    }${host ? ` on ${host}` : ""} — link held until sent`
  );
  if (wrongHost) {
    // The link works and the meeting exists, but it is in somebody else's
    // schedule. Say it now, where the officer can act, not three days later.
    console.error(
      `[meetings] ${meeting.id} created on ${host} but ZOOM_ACCOUNT is ${config.zoomAccount} — the room will NOT appear in that account's schedule.`
    );
  }

  return {
    ok: true,
    meeting: summary,
    zoom: {
      configured: zoomConfigured(),
      created: summary.zoomStatus === "created",
      error: meeting.zoomError || "",
      hostEmail: summary.zoomHostEmail || "",
      expectedHost: config.zoomAccount,
      wrongHost,
      note: wrongHost
        ? `${host} is the mailbox that owns this meeting, and only that mailbox will see it under Meetings — the join link is still working. Set ZOOM_ACCOUNT to the intended licensed mailbox before creating future meetings. To move this booking, cancel the existing room manually and arrange a replacement; do not create a duplicate.`
        : ""
    },
    // Nothing has gone to the client yet. The officer presses Send.
    emailed: false,
    awaitingSend: bookingZoomReady(meeting)
  };
}

/**
 * Step 3 — the officer sends the link to the client.
 *
 * The Zoom link already exists; this is the deliberate act of releasing it.
 * Until Send is pressed the client has been told their request is being
 * arranged but has no link, which is what lets the Center move a meeting
 * without contradicting itself.
 */
async function sendMeetingLink(meeting, { note = "", author = "cms" } = {}) {
  if (meeting.status === "sent") {
    return { ok: false, status: 409, error: "The link has already been sent for this booking." };
  }
  if (meeting.status !== "accepted") {
    return {
      ok: false,
      status: 409,
      error: `That booking is ${meeting.status}. Accept it first so Zoom creates the link, then send it.`
    };
  }
  if (!bookingZoomReady(meeting)) {
    return {
      ok: false,
      status: 409,
      error:
        "Zoom has not created a link for every day of this booking" +
        (meeting.zoomError ? `: ${meeting.zoomError}` : ".") +
        " Fix the Zoom problem and use Try Zoom again."
    };
  }

  const delivered = await deliverAndDescribe(
    meetingLinkMessage(meeting, note),
    { meetingId: meeting.id },
    meeting.email
  );

  // "file" is not "emailed". A message written to data/submissions because the
  // mail plan cannot reach the address must not be reported as delivered: that
  // is how a student waits for a link nobody sent.
  if (delivered.channel !== "email") {
    // Leave the booking accepted: the link exists and the officer must be able
    // to try again without losing the Zoom meeting.
    return {
      ok: false,
      status: 502,
      error: `The link could not be emailed: ${
        delivered.error || "no delivery channel is available"
      } The booking is still accepted, so try Send again once the address can be reached.`
    };
  }

  meeting.status = "sent";
  meeting.sentAt = new Date().toISOString();
  meeting.sentBy = author;
  meeting.emailedAt = meeting.sentAt;
  if (note) meeting.sendNote = note;
  persistMeeting(meeting);

  notifyStaff();
  console.log(`[meetings] ${meeting.id} link sent to ${meeting.email} by ${author}`);

  return { ok: true, meeting: meetingSummary(meeting), emailed: true, emailError: "" };
}

/**
 * Decline at any stage.
 *
 * A booking can be turned down before or after approval, and an accepted one
 * can be released — which must cancel the Zoom meeting, or the client keeps a
 * link to a room nobody will open.
 */
async function declineMeeting(meeting, { reason = "", notify = true, author = "cms" } = {}) {
  if (meeting.status === "declined") {
    return { ok: false, status: 409, error: "That booking has already been declined." };
  }

  // Declining an accepted (or already sent) booking means the meeting is off:
  // the Zoom meeting must go with it, or the client keeps a link to a room
  // nobody will open.
  const wasAccepted = meeting.status === "accepted" || meeting.status === "sent";
  let zoomCancelled = null;
  if (wasAccepted) {
    const headlineId = meeting.zoomMeeting && meeting.zoomMeeting.id;
    const days = Array.isArray(meeting.days) ? meeting.days : [];
    const ids = [...new Set([headlineId, ...days.map((day) => day.zoom && day.zoom.meetingId)].filter(Boolean))];
    const failures = [];
    for (const zoomId of ids) {
      const result = await deleteZoomMeeting(zoomId);
      if (!result.ok) {
        failures.push({ id: zoomId, reason: result.reason || "Zoom did not confirm cancellation.", at: new Date().toISOString() });
        console.error(`[meetings] ${meeting.id} zoom meeting ${zoomId} could not be cancelled: ${result.reason || "no reason"}`);
      }
      for (const day of days) {
        if (!day.zoom || day.zoom.meetingId !== zoomId) continue;
        if (result.ok) {
          day.zoom.cancelled = true;
          day.zoom.joinUrl = "";
          day.zoom.startUrl = "";
          day.zoom.password = "";
        } else day.zoom.cancellationError = result.reason || "Zoom did not confirm cancellation.";
      }
    }
    if (failures.length) meeting.zoomUncancelled = { ...failures[0], failures };
    else delete meeting.zoomUncancelled;
    if (headlineId && failures.some((entry) => entry.id === headlineId)) {
      // Keep the working headline link so staff can cancel it by hand.
    } else {
      meeting.zoomMeeting = null;
      meeting.zoomJoinUrl = "";
      meeting.zoomLink = "";
    }
    meeting.zoomReservedAt = null;
    meeting.zoomCancelled = Boolean(ids.length) && failures.length === 0;
    zoomCancelled = ids.length ? failures.length === 0 : null;
  }

  meeting.status = "declined";
  meeting.decidedAt = new Date().toISOString();
  meeting.decidedBy = author;
  if (reason) meeting.note = reason;
  persistMeeting(meeting);

  // A decline is silent unless the officer explicitly asked for the client to be
  // told (the CMS sends notify only when a note was written). Mail is for the
  // Unit's message to the client, not for every state change.
  let delivered = { channel: null, error: "" };
  if (notify) {
    delivered = await deliverAndDescribe(
      meetingDecisionMessage(meeting, "declined", reason),
      { meetingId: meeting.id },
      meeting.email
    );
    if (delivered.channel === "email") meeting.emailedAt = new Date().toISOString();
    else console.error(`[meetings] ${meeting.id} declined but the client was not emailed:`, delivered.error || delivered.channel);
    persistMeeting(meeting);
  } else {
    console.log(`[meetings] ${meeting.id} declined by ${author} — client not emailed (silent decline)`);
  }

  notifyStaff();
  console.log(`[meetings] ${meeting.id} declined by ${author} — block released`);

  return {
    ok: true,
    meeting: meetingSummary(meeting),
    emailed: delivered.channel === "email",
    emailError: delivered.error || "",
    cancelledZoom: zoomCancelled
  };
}

/** POST /api/meetings/:id/decide — { action: "accept" | "decline", note?, notify? } */
async function handleMeetingDecide(request, response, id) {
  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed." }, { Allow: "POST" });
    return;
  }
  if (!config.bridgeToken) {
    sendJson(response, 503, {
      code: "BRIDGE_CLOSED",
      error: "Booking decisions are switched off: INTERNAL_BRIDGE_TOKEN is not set in the website's .env."
    });
    return;
  }
  if (!bridgeAuthorised(request)) {
    sendJson(response, 401, { error: "Not authorised." });
    return;
  }

  const meeting = findMeeting(id);
  if (!meeting) {
    sendJson(response, 404, { error: "That booking was not found." });
    return;
  }

  let body;
  try {
    body = await readJsonBody(request);
  } catch (error) {
    sendJson(response, error.status || 400, { error: error.message || "Please send valid JSON." });
    return;
  }

  const action = String(body.action || "").toLowerCase();
  const note = String(body.note || "").slice(0, 2000).trim();
  const notify = body.notify !== false;
  const author = String(body.author || "cms").slice(0, 160);

  // One decision at a time per booking. Accepting makes a long call to Zoom,
  // and the status is only written after it returns — so two officers (or one
  // officer double-clicking) both passed the "is it still approved?" test and
  // both asked Zoom for a meeting. One booking ended up with two rooms, only
  // one of which was recorded. The first decision now holds the booking.
  if (decisionInFlight.has(meeting.id)) {
    sendJson(response, 409, {
      code: "DECISION_IN_FLIGHT",
      error: "Someone (or another tab) is already deciding this booking. Wait for that to finish, then reload."
    });
    return;
  }
  decisionInFlight.add(meeting.id);
  try {
    await decideAndRespond(response, meeting, { action, note, notify, author });
  } finally {
    decisionInFlight.delete(meeting.id);
  }
}

/** The decision itself, split out so the in-flight guard above always releases. */
async function decideAndRespond(response, meeting, { action, note, notify, author }) {
  /*
   * The chain: pending -> approved (director) -> accepted (unit, creates Zoom)
   *               -> sent (unit presses Send, the client gets the link)
   * and "decline" from any of those, which cancels the Zoom meeting if one
   * exists.
   */
  let result;
  if (action === "approve") result = await approveMeeting(meeting, { note, author });
  else if (action === "accept") result = await acceptMeeting(meeting, { officerNote: note, author });
  else if (action === "send") result = await sendMeetingLink(meeting, { note, author });
  else if (action === "decline") result = await declineMeeting(meeting, { reason: note, notify, author });
  else {
    sendJson(response, 400, { error: 'Action must be "approve", "accept", "send" or "decline".' });
    return;
  }

  if (!result.ok) {
    sendJson(response, result.status || 400, { error: result.error });
    return;
  }
  sendJson(response, 200, result);
}

/** GET /api/meetings/:id — the booking as it stands, for the CMS to mirror. */
function handleMeetingRead(request, response, id) {
  if (!config.bridgeToken) {
    sendJson(response, 503, { code: "BRIDGE_CLOSED", error: "The booking bridge is switched off." });
    return;
  }
  if (!bridgeAuthorised(request)) {
    sendJson(response, 401, { error: "Not authorised." });
    return;
  }
  const meeting = findMeeting(id);
  if (!meeting) {
    sendJson(response, 404, { error: "That booking was not found." });
    return;
  }
  sendJson(response, 200, { meeting: meetingSummary(meeting) });
}

/* --- Top-level router ----------------------------------------------------- */

/**
 * When the page is served from a different local port than the API (Live
 * Server, a `file://` page), the browser treats the call as cross-origin and
 * needs explicit permission. Echo the caller's origin back only when it has
 * already passed the origin check above. Nothing is relaxed in production.
 */
function applyCorsHeaders(request, response) {
  const origin = request.headers.origin;
  if (!origin) return;

  // A page opened from disk (file://) is an opaque origin and cannot be named
  // in Access-Control-Allow-Origin. It carries no cookie, so a wildcard is safe
  // here and still limited to development by isAllowedOrigin().
  if (origin === "null") {
    if (!isAllowedOrigin(request)) return;
    response.setHeader("Access-Control-Allow-Origin", "*");
    response.setHeader("Vary", "Origin");
    return;
  }
  if (!isAllowedOrigin(request)) return;
  if (parseOrigin(origin)?.host === requestHostname(request)) return; // same origin

  response.setHeader("Access-Control-Allow-Origin", origin);
  response.setHeader("Access-Control-Allow-Credentials", "true");
  response.setHeader("Vary", "Origin");
}

const server = http.createServer(async (request, response) => {
  const startedAt = process.hrtime.bigint();

  response.on("finish", () => {
    const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
    console.log(`${request.method} ${request.url} ${response.statusCode} ${ms.toFixed(1)}ms`);
  });

  try {
    const pathname = safeDecodePathname(request.url || "/");
    if (pathname === null) {
      sendJson(response, 400, { error: "Invalid request path." });
      return;
    }

    // The old checkout redirect is gone for every method, including POST.
    // Do not let the static-file method guard turn it into a 405.
    if (pathname === "/pay" || pathname.startsWith("/pay/")) {
      sendNotFound(request, response);
      return;
    }

    if (pathname.startsWith("/api/")) {
      applyCorsHeaders(request, response);

      // Preflight for the cross-origin JSON POSTs described above.
      if (request.method === "OPTIONS") {
        response.writeHead(204, {
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, X-Desk-Session",
          "Access-Control-Max-Age": "600",
          ...SECURITY_HEADERS
        });
        response.end();
        return;
      }
    }

    if (pathname === "/api/health") {
      sendJson(response, 200, {
        status: "ok",
        service: "ict-innovation-center",
        emailDelivery: deliveryLabel(),
        mail: {
          // What an operator needs to know before trusting a "sent" result.
          from: config.mailFromEmail || "(service default)",
          testMode: config.mailTestMode && Boolean(config.mailTestRecipient),
          testRecipient: config.mailTestMode ? config.mailTestRecipient : "",
          recipientAllowlist: config.mailRecipientAllowlist,
          // Which transport is live, and — the question that matters — can it
          // reach an address other than the Center's own? The CMS reads these
          // two fields and warns the officer before they claim a client was
          // emailed.
          channel: deliveryLabel(),
          smtp: smtpConfigured(),
          fromMailbox: smtpConfigured() ? config.smtpFromEmail : config.mailFromEmail,
        },
        database: db.dbLabel(),
        tickets: tickets.length,
        // The ict-cms app reads these two to tell an administrator whether the
        // website is holding the same records it can see. A bare "ok" hid the
        // case where the two stores had drifted apart.
        records: {
          tickets: tickets.length,
          meetings: meetings.length,
          unitRequests: unitRequests.length
        },
        uptimeSeconds: Math.round(process.uptime())
      });
      return;
    }

    if (pathname === "/api/portal/issues") {
      handlePortalIssues(request, response);
      return;
    }

    // Google sign-in for the portal: start, callback, "who am I", sign out.
    if (pathname === "/api/portal/auth/google") {
      handlePortalAuthStart(request, response);
      return;
    }
    if (pathname === "/api/portal/auth/google/callback") {
      await handlePortalAuthCallback(request, response);
      return;
    }
    if (pathname === "/api/portal/session") {
      handlePortalSession(request, response);
      return;
    }
    if (pathname === "/api/portal/signout") {
      handlePortalSignOut(request, response);
      return;
    }
    if (pathname === "/api/portal/claim") {
      await handlePortalClaimEmail(request, response);
      return;
    }
    if (pathname === "/api/portal/face/verify") {
      sendJson(response, 410, { error: "Photo upload is no longer accepted. Start a live camera challenge." });
      return;
    }
    if (pathname === "/api/portal/face/challenge") {
      await portalFace.start(request, response);
      return;
    }
    if (pathname === "/api/portal/face/pose") {
      await portalFace.pose(request, response);
      return;
    }
    if (pathname === "/api/portal/face/frame") {
      await portalFace.frame(request, response);
      return;
    }
    if (pathname === "/api/portal/registrations") {
      await handlePortalRegistration(request, response);
      return;
    }

    if (pathname === "/api/unit-requests/website" && request.method === "POST") {
      await handleUnitRequestCreate(request, response, "website");
      return;
    }

    if (pathname === "/api/unit-requests/webometrics" && request.method === "POST") {
      await handleUnitRequestCreate(request, response, "webometrics");
      return;
    }

    // Every other unit's form. One route shape, one engine: the desk is the
    // last path segment, so a new unit never needs a new endpoint.
    const deskMatch = pathname.match(/^\/api\/desk-requests\/([a-z]+)$/);
    if (deskMatch && request.method === "POST") {
      if (deskMatch[1] === "metrics") await handleUnitRequestCreate(request, response, "webometrics");
      else await handleDeskRequestCreate(request, response, deskMatch[1]);
      return;
    }

    const deskReplyMatch = pathname.match(/^\/api\/desk-requests\/([A-Za-z0-9-]+)\/reply$/);
    if (deskReplyMatch && request.method === "POST") {
      await handleDeskRequestReply(request, response, deskReplyMatch[1]);
      return;
    }

    if (pathname === "/api/meetings/availability") {
      handleMeetingAvailability(request, response);
      return;
    }

    if (pathname === "/api/meetings") {
      await handleMeetingCreate(request, response);
      return;
    }

    // A single booking. `decide` is checked first: accept/decline is the one
    // that touches Zoom and the client's inbox.
    const meetingDecide = pathname.match(/^\/api\/meetings\/([^/]+)\/decide$/);
    if (meetingDecide) {
      await handleMeetingDecide(request, response, decodeURIComponent(meetingDecide[1]));
      return;
    }

    const meetingById = pathname.match(/^\/api\/meetings\/([^/]+)$/);
    if (meetingById && request.method === "GET") {
      handleMeetingRead(request, response, decodeURIComponent(meetingById[1]));
      return;
    }

    if (pathname === "/api/portal/lookup") {
      await handlePortalLookup(request, response);
      return;
    }

    if (pathname === "/api/portal/tickets") {
      await handlePortalTicketCreate(request, response);
      return;
    }

    if (pathname === "/api/service-requests" || pathname === "/api/meeting-requests") {
      await handleRequestEndpoint(request, response, pathname === "/api/meeting-requests" ? "meeting" : "service");
      return;
    }

    if (pathname.startsWith("/api/")) {
      sendJson(response, 404, { error: "Not found." });
      return;
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      sendJson(response, 405, { error: "Method not allowed." }, { Allow: "GET, HEAD" });
      return;
    }

    serveStatic(request, response, pathname);
  } catch (error) {
    console.error("[app] unhandled error:", (error && error.stack) || error);
    if (!response.writableEnded) {
      sendJson(response, 500, { error: "Something went wrong. Please try again." });
    }
  }
});

// Keep-alive and header timeouts: cheap protection against slow clients.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 70_000;
server.requestTimeout = 30_000;

if (require.main === module) server.listen(config.port, config.host, () => {
  const shownHost = config.host === "0.0.0.0" || config.host === "::" ? "localhost" : config.host;
  const origin = `http://${shownHost}:${config.port}`;

  console.log("");
  console.log("  ICT Innovation Center");
  console.log(`  → ${origin}`);
  console.log(`  → environment: ${config.nodeEnv}`);
  console.log(`  → database: ${db.dbLabel()}`);
  console.log(`  → request delivery: ${describeDelivery()}`);
  console.log(
    `  → student records: ${studentDirectory.source} (${studentRecords.size} students${
      studentRecordsAreSample ? ", SAMPLE — set STUDENT_RECORDS_FILE" : ""
    })`
  );
  console.log(
    `  → zoom account: ${config.zoomAccount} — ${
      zoomConfigured() ? "credentials present, checking with Zoom…" : "API not configured, bookings are recorded only"
    }`
  );
  console.log("");

  if (zoomConfigured()) {
    // Presence of three values is not the same as a working integration. Ask
    // Zoom for a token so the operator learns now, not when an officer presses
    // Accept in front of a client.
    zoomAccessToken()
      .then(() => {
        console.log("     Zoom answered: meetings will be created when a booking is accepted.");
        console.log("");
      })
      .catch((error) => {
        console.log(`     Zoom refused the credentials: ${error.message}`);
        console.log("     Bookings can still be accepted, but no meeting is created and no join link is sent.");
        console.log("");
      });
  }

  if (db.dbEnabled()) {
    // Check the database is really answering. It is async, so it prints a
    // moment after the rest of the banner. The content itself keeps coming
    // from index.html until it does.
    db.dbPing().then((ping) => {
      if (!ping.ok) {
        console.log(`     Database did not answer (${ping.reason}). Content is served from index.html as written.`);
        console.log("");
      }
    });
  } else {
    console.log("  → content: from index.html as written — no database configured");
    console.log("  → requests: saved to data/submissions/ — no database configured");
    console.log("");
  }

  if (!resendConfigured() && config.emailMode !== "file") {
    console.log("  Resend is not configured, so requests are saved to data/submissions/.");
    console.log("  Add RESEND_API_KEY and RESEND_FROM_EMAIL to .env to send them by email instead.");
    console.log("");
  }
});

function describeDelivery() {
  if (config.emailMode === "file") return "local store (EMAIL_MODE=file)";
  // Say whether an ordinary client address can be reached, because that is the
  // question the banner is really answering.
  if (config.emailMode === "smtp" || (config.emailMode === "auto" && smtpConfigured())) {
    return smtpConfigured()
      ? `SMTP from ${config.smtpFromEmail} — reaches any address`
      : "SMTP NOT configured (SMTP_PASS is empty) — falls back to EmailJS";
  }
  if (config.emailMode === "emailjs") {
    return emailjsConfigured() ? "EmailJS (required)" : "EmailJS NOT configured — no email will be sent";
  }
  if (config.emailMode === "resend") return "Resend email (required)";
  // EmailJS with no SMTP is the arrangement that loses clients' mail: it
  // accepts every address and delivers only to the account's own. The banner
  // says so rather than looking like a healthy setup.
  if (emailjsConfigured()) {
    return "EmailJS — its free plan delivers only to the account's own address; set SMTP_PASS to reach clients";
  }
  return resendConfigured() ? "Resend email" : "local store (no email service configured)";
}

if (require.main === module) server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    console.error(`Port ${config.port} is already in use. Set PORT in .env or stop the other process.`);
    process.exit(1);
  }
  console.error("Server error:", error);
  process.exit(1);
});

function shutdown(signal) {
  console.log(`\n${signal} received — shutting down gracefully.`);
  server.closeAllConnections();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5_000).unref();
}

if (require.main === module) process.on("SIGINT", () => shutdown("SIGINT"));
if (require.main === module) process.on("SIGTERM", () => shutdown("SIGTERM"));
if (require.main === module) process.on("unhandledRejection", (reason) => {
  console.error("Unhandled promise rejection:", reason);
});

/*
 * A stray error in one request must never take the whole site down — during a
 * demonstration that would look like the server "disappearing". Log it loudly
 * and keep serving; every request handler already catches its own failures.
 */
if (require.main === module) process.on("uncaughtException", (error) => {
  if (error && error.code === "EADDRINUSE") {
    console.error(`Port ${config.port} is already in use. Set PORT in .env or stop the other process.`);
    process.exit(1);
  }
  console.error("[server] Uncaught error (still running):", error);
});

module.exports = { server, renderHomePage, meetings, persistMeeting, tickets, persistTicket, portalRegistrations, persistPortalRegistration, unitRequests, persistUnitRequest, acceptMeeting, declineMeeting, bookingZoomReady, validateUnitRequest, publicTicket };
