"use strict";

const fs = require("node:fs");
const path = require("node:path");

const URL_NAMES = ["SUPABASE_URL", "SUPABASE_PROJECT_URL", "NEXT_PUBLIC_SUPABASE_URL"];
const KEY_NAMES = ["SUPABASE_SECRET_KEY", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_SERVICE_KEY"];
const PUBLIC_KEY_NAMES = ["SUPABASE_ANON_KEY", "SUPABASE_PUBLISHABLE_KEY", "NEXT_PUBLIC_SUPABASE_ANON_KEY", "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"];
const GROUPS = [URL_NAMES, KEY_NAMES];

// A shared project .env may also contain payment, SMTP and other private keys.
// The CMS only imports the settings it actually uses; its own files may still
// provide any setting for forward compatibility.
const SHARED_NAMES = new Set([
  ...URL_NAMES, ...KEY_NAMES, ...PUBLIC_KEY_NAMES,
  "SITE_URL", "WEBSITE_URL", "CMS_WEBSITE_URL", "INTERNAL_BRIDGE_TOKEN",
  "NODE_ENV", "ALLOW_IFRAME", "FRAME_ANCESTORS",
  "EMAILJS_SERVICE_ID", "EMAILJS_TEMPLATE_ID", "EMAILJS_PUBLIC_KEY", "EMAILJS_USER_ID",
  "EMAILJS_PRIVATE_KEY", "EMAILJS_API_URL", "EMAILJS_FROM_NAME", "EMAILJS_REPLY_TO"
]);

function nonempty(value) {
  return value !== undefined && value !== null && String(value).trim() !== "";
}

function sharedName(name) {
  return name !== "CMS_ENV_FILE" && (name.startsWith("CMS_") || SHARED_NAMES.has(name));
}

function parseValue(raw) {
  const value = raw.trim();
  const quote = value[0];
  if (quote === '"' || quote === "'") {
    let result = "";
    for (let index = 1; index < value.length; index += 1) {
      const char = value[index];
      if (char === "\\" && index + 1 < value.length) {
        const next = value[index + 1];
        if (next === quote || next === "\\") { result += next; index += 1; continue; }
        if (quote === '"' && (next === "n" || next === "r")) {
          result += next === "n" ? "\n" : "\r"; index += 1; continue;
        }
      }
      if (char === quote) {
        const tail = value.slice(index + 1).trim();
        if (!tail || tail.startsWith("#")) return result;
        break;
      }
      result += char;
    }
  }
  // An unquoted # starts a comment only after whitespace; passwords and URLs
  // can contain a literal #, and quoted values can contain either form.
  return value.replace(/\s+#.*$/, "").trim();
}

function parseEnvironment(contents) {
  const values = Object.create(null);
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (match) {
      const value = parseValue(match[2]);
      if (nonempty(value) || !nonempty(values[match[1]])) values[match[1]] = value;
    }
  }
  return values;
}

function pick(environment, names) {
  for (const name of names) {
    if (nonempty(environment[name])) return { name, value: String(environment[name]).trim() };
  }
  return { name: "", value: "" };
}

function pickSecret(environment) {
  let publicCandidate = null;
  for (const name of KEY_NAMES) {
    if (!nonempty(environment[name])) continue;
    const candidate = { name, value: String(environment[name]).trim() };
    if (!publicKey(candidate.value)) return candidate;
    if (!publicCandidate) publicCandidate = candidate;
  }
  return publicCandidate || { name: "", value: "" };
}

function groupValue(environment, group) {
  return group === KEY_NAMES ? pickSecret(environment) : pick(environment, group);
}

function loadEnvironment({ root = __dirname, environment = process.env } = {}) {
  const files = [];
  const explicit = nonempty(environment.CMS_ENV_FILE) ? String(environment.CMS_ENV_FILE).trim() : "";
  if (explicit) {
    const explicitPath = path.resolve(root, explicit);
    const sharedPaths = [path.resolve(root, "..", ".env"), path.resolve(root, "..", "..", ".env")];
    files.push({ path: explicitPath, label: "CMS_ENV_FILE", shared: sharedPaths.includes(explicitPath), explicit: true });
  }
  files.push(
    { path: path.join(root, ".env"), label: "ict-cms/.env", shared: false },
    { path: path.join(root, ".env.cms"), label: "ict-cms/.env.cms", shared: false },
    { path: path.join(root, "..", ".env"), label: "ICT/.env", shared: true },
    { path: path.join(root, "..", "..", ".env"), label: "repository .env", shared: true }
  );

  const seen = new Set();
  const groupSet = new Set(GROUPS.filter((names) => {
    const selected = groupValue(environment, names);
    return selected.name && (names !== KEY_NAMES || !publicKey(selected.value));
  }));
  const result = [];
  for (const file of files) {
    const absolute = path.resolve(file.path);
    if (seen.has(absolute)) continue;
    seen.add(absolute);
    let contents;
    try {
      contents = fs.readFileSync(absolute, "utf8");
    } catch (error) {
      const status = error.code === "ENOENT" ? "missing" : "unreadable";
      result.push({ label: file.label, status, ...(file.explicit ? { explicit: true } : {}) });
      continue;
    }
    result.push({ label: file.label, status: "found", ...(file.explicit ? { explicit: true } : {}) });
    const values = parseEnvironment(contents);
    for (const group of GROUPS) {
      if (groupSet.has(group)) continue;
      if (file.shared && !group.some((name) => sharedName(name))) continue;
      const selected = groupValue(values, group);
      if (selected.name) {
        const current = environment[selected.name];
        const replacePublic = group === KEY_NAMES && nonempty(current) && publicKey(String(current)) && !publicKey(selected.value);
        if (!nonempty(current) || replacePublic) environment[selected.name] = selected.value;
        if (group !== KEY_NAMES || !publicKey(selected.value)) groupSet.add(group);
      }
    }
    const grouped = new Set(GROUPS.flat());
    for (const [name, value] of Object.entries(values)) {
      if (grouped.has(name) || (file.shared && !sharedName(name)) || !nonempty(value) || nonempty(environment[name])) continue;
      environment[name] = value;
    }
  }
  return result;
}

function validProjectUrl(value) {
  if (!value) return false;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) return false;
    if (url.protocol === "https:") return Boolean(url.hostname);
    return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]", "host.docker.internal"].includes(url.hostname);
  } catch {
    return false;
  }
}

function publicKey(value) {
  if (value.startsWith("sb_publishable_")) return true;
  const parts = value.split(".");
  if (parts.length !== 3) return false;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return payload.role === "anon" || payload.role === "authenticated";
  } catch {
    return false;
  }
}

function supabaseSettings(environment = process.env) {
  const url = pick(environment, URL_NAMES);
  const key = pickSecret(environment);
  const missing = [];
  if (!url.value) missing.push("SUPABASE_URL");
  if (!key.value) missing.push("SUPABASE_SECRET_KEY");
  const invalidUrl = Boolean(url.value && !validProjectUrl(url.value));
  const isPublicKey = Boolean(key.value && publicKey(key.value));
  const publicKeyOnly = !key.value && Boolean(pick(environment, PUBLIC_KEY_NAMES).name);
  return {
    url: url.value.replace(/\/+$/, ""), key: key.value,
    configured: Boolean(url.value && key.value && !invalidUrl && !isPublicKey),
    urlVariable: url.name, keyVariable: key.name,
    missing, invalidUrl, publicKey: isPublicKey, publicKeyOnly
  };
}

function configurationProblem(settings = supabaseSettings()) {
  if (settings.configured) return "";
  if (settings.invalidUrl) return "The CMS received an invalid Supabase project URL. Use an HTTPS project URL (HTTP is allowed only on localhost), then restart the CMS.";
  if (settings.publicKey) return "The CMS received a public/anonymous Supabase key. It needs a server-side secret (SUPABASE_SECRET_KEY or SUPABASE_SERVICE_ROLE_KEY). Update the CMS environment and restart it.";
  if (settings.publicKeyOnly) return "The CMS found only a public/anonymous Supabase key. It needs a server-side secret (SUPABASE_SECRET_KEY or SUPABASE_SERVICE_ROLE_KEY), not an anon or publishable key. If it is already in your .env, make sure that file is available to the CMS process and restart it.";
  const names = settings.missing.join(" and ");
  return `No database is configured for the CMS: it did not receive ${names}. If these are already in your .env, make sure that file is available to the CMS process and restart it. The CMS checks ict-cms/.env, ICT/.env and the repository .env; SUPABASE_SERVICE_ROLE_KEY is also accepted.`;
}

function configurationCode(settings = supabaseSettings()) {
  if (settings.configured) return "";
  if (settings.invalidUrl) return "INVALID_SUPABASE_URL";
  if (settings.publicKey || settings.publicKeyOnly) return "PUBLIC_SUPABASE_KEY";
  return "NO_DB";
}

module.exports = { loadEnvironment, parseEnvironment, supabaseSettings, configurationProblem, configurationCode };
