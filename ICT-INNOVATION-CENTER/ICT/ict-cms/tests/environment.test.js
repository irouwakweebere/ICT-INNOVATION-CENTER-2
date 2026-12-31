"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const net = require("node:net");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { loadEnvironment, parseEnvironment, supabaseSettings, configurationProblem, configurationCode } = require("../environment");
const { hashPassword } = require("../auth");

function fixture(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ict-cms-env-"));
  const project = path.join(repo, "ICT");
  const cms = path.join(project, "ict-cms");
  fs.mkdirSync(cms, { recursive: true });
  t.after(async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    try {
      fs.rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
      if (error.code !== "EPERM") throw error;
    }
  });
  return { repo, project, cms };
}

function write(folder, name, contents) { fs.writeFileSync(path.join(folder, name), contents); }
const url = "https://fixture.supabase.co";

test("CMS reads its own .env and preserves nonempty process variables", (t) => {
  const { cms } = fixture(t);
  write(cms, ".env", `SUPABASE_URL=${url}\nSUPABASE_SECRET_KEY=file-key\nCMS_PORT=4200\n`);
  const env = { SUPABASE_SECRET_KEY: "process-key", CMS_PORT: "" };
  const files = loadEnvironment({ root: cms, environment: env });
  assert.equal(env.SUPABASE_URL, url);
  assert.equal(env.SUPABASE_SECRET_KEY, "process-key");
  assert.equal(env.CMS_PORT, "4200");
  assert.deepEqual(files[0], { label: "ict-cms/.env", status: "found" });
});

test("CMS falls back to the shared project .env when its own file is absent or blank", (t) => {
  const { project, cms } = fixture(t);
  write(project, ".env", `SUPABASE_URL=${url}\nSUPABASE_SERVICE_ROLE_KEY=shared-key\nCMS_ADMIN_EMAIL=staff@example.test\nPAYSTACK_SECRET_KEY=not-for-cms\nPORT=9999\n`);
  write(cms, ".env", "SUPABASE_URL=\nSUPABASE_SECRET_KEY=\n");
  const env = { SUPABASE_URL: "", SUPABASE_SECRET_KEY: "  " };
  const files = loadEnvironment({ root: cms, environment: env });
  assert.equal(env.SUPABASE_URL, url);
  assert.equal(env.SUPABASE_SERVICE_ROLE_KEY, "shared-key");
  assert.equal(env.CMS_ADMIN_EMAIL, "staff@example.test");
  assert.equal(env.PAYSTACK_SECRET_KEY, undefined);
  assert.equal(env.PORT, undefined);
  assert.deepEqual(files.map((file) => file.status), ["found", "missing", "found", "missing"]);
  assert.equal(supabaseSettings(env).configured, true);
});

test("repository-root .env is a fallback and is independent of working directory", (t) => {
  const { repo, cms } = fixture(t);
  write(repo, ".env", `SUPABASE_URL=${url}\nSUPABASE_SECRET_KEY=repo-key\n`);
  const env = {};
  loadEnvironment({ root: cms, environment: env });
  assert.equal(env.SUPABASE_URL, url);
  assert.equal(env.SUPABASE_SECRET_KEY, "repo-key");
});

test("CMS-specific aliases beat lower-priority canonical names and process aliases beat files", (t) => {
  const { project, cms } = fixture(t);
  write(project, ".env", `SUPABASE_URL=${url}\nSUPABASE_SECRET_KEY=parent-key\n`);
  write(cms, ".env", "SUPABASE_SERVICE_ROLE_KEY=cms-key\n");
  const env = {};
  loadEnvironment({ root: cms, environment: env });
  assert.equal(supabaseSettings(env).key, "cms-key");
  assert.equal(env.SUPABASE_SECRET_KEY, undefined);

  const processEnv = { SUPABASE_SERVICE_ROLE_KEY: "process-alias" };
  write(cms, ".env", "SUPABASE_SECRET_KEY=cms-canonical\n");
  loadEnvironment({ root: cms, environment: processEnv });
  assert.equal(supabaseSettings(processEnv).key, "process-alias");
  assert.equal(processEnv.SUPABASE_SECRET_KEY, undefined);
});

test("a known public key in a secret slot does not mask a real service-role key", (t) => {
  const { project, cms } = fixture(t);
  write(cms, ".env", "SUPABASE_SECRET_KEY=sb_publishable_fixture\n");
  write(project, ".env", `SUPABASE_URL=${url}\nSUPABASE_SERVICE_ROLE_KEY=shared-service-key\n`);
  const env = {};
  loadEnvironment({ root: cms, environment: env });
  assert.equal(supabaseSettings(env).configured, true);
  assert.equal(supabaseSettings(env).key, "shared-service-key");
  const processEnv = { SUPABASE_SECRET_KEY: "sb_publishable_process" };
  write(cms, ".env", "SUPABASE_SECRET_KEY=valid-cms-key\n");
  loadEnvironment({ root: cms, environment: processEnv });
  assert.equal(supabaseSettings(processEnv).key, "valid-cms-key");
});

test("explicit CMS_ENV_FILE overrides defaults and a missing explicit file still falls back", (t) => {
  const { project, cms } = fixture(t);
  write(project, ".env", `SUPABASE_URL=${url}\nSUPABASE_SECRET_KEY=parent-key\n`);
  write(cms, "custom.env", "SUPABASE_SECRET_KEY=custom-key\n");
  const env = { CMS_ENV_FILE: "custom.env" };
  const files = loadEnvironment({ root: cms, environment: env });
  assert.equal(env.SUPABASE_SECRET_KEY, "custom-key");
  assert.equal(env.SUPABASE_URL, url);
  assert.deepEqual(files[0], { label: "CMS_ENV_FILE", status: "found", explicit: true });
  const missing = { CMS_ENV_FILE: "not-here.env" };
  const fallback = loadEnvironment({ root: cms, environment: missing });
  assert.equal(missing.SUPABASE_SECRET_KEY, "parent-key");
  assert.deepEqual(fallback[0], { label: "CMS_ENV_FILE", status: "missing", explicit: true });
  write(project, ".env", "SUPABASE_SECRET_KEY=parent-key\nPAYSTACK_SECRET_KEY=not-for-cms\n");
  const shared = { CMS_ENV_FILE: "../.env" };
  loadEnvironment({ root: cms, environment: shared });
  assert.equal(shared.SUPABASE_SECRET_KEY, "parent-key");
  assert.equal(shared.PAYSTACK_SECRET_KEY, undefined);
});

test("env parser accepts export, quotes, equals, literal hashes and whitespace comments", () => {
  const parsed = parseEnvironment('\ufeff# comment\nexport SUPABASE_URL="https://example.test" # note\nSECRET=abc#def\nQUOTED="one # two"\nSINGLE=\'literal # hash\'\nEQUALS=a=b=c\nEMPTY=\n');
  assert.deepEqual({ ...parsed }, { SUPABASE_URL: "https://example.test", SECRET: "abc#def", QUOTED: "one # two", SINGLE: "literal # hash", EQUALS: "a=b=c", EMPTY: "" });
});

test("public keys are never accepted as CMS credentials and invalid URLs are identified", () => {
  for (const name of ["SUPABASE_ANON_KEY", "SUPABASE_PUBLISHABLE_KEY", "NEXT_PUBLIC_SUPABASE_ANON_KEY", "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"]) {
    const settings = supabaseSettings({ SUPABASE_URL: url, [name]: "public-key" });
    assert.equal(settings.configured, false);
    assert.equal(settings.publicKeyOnly, true);
    assert.equal(configurationCode(settings), "PUBLIC_SUPABASE_KEY");
    assert.match(configurationProblem(settings), /not an anon or publishable key/);
  }
  const publicValue = `header.${Buffer.from(JSON.stringify({ role: "anon" })).toString("base64url")}.signature`;
  for (const key of ["sb_publishable_fixture", publicValue]) {
    const settings = supabaseSettings({ SUPABASE_URL: url, SUPABASE_SECRET_KEY: key });
    assert.equal(settings.configured, false);
    assert.equal(settings.publicKey, true);
    assert.equal(configurationCode(settings), "PUBLIC_SUPABASE_KEY");
    assert.doesNotMatch(configurationProblem(settings), new RegExp(key));
  }
  for (const badUrl of ["not-a-url", "http://outside.example.test", "https://user:password@example.test", "https://example.test?token=abc"]) {
    assert.equal(supabaseSettings({ SUPABASE_URL: badUrl, SUPABASE_SECRET_KEY: "key" }).invalidUrl, true);
  }
  assert.equal(supabaseSettings({ SUPABASE_URL: "http://127.0.0.1:54321", SUPABASE_SECRET_KEY: "test-key" }).configured, true);
});

async function availablePort() {
  const listener = net.createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  return port;
}

async function waitForListening(child) {
  await new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => { cleanup(); reject(new Error("CMS did not start")); }, 8000);
    const cleanup = () => { clearTimeout(timer); child.stdout.off("data", data); child.off("exit", exit); };
    const data = (chunk) => { output += chunk; if (output.includes("Content Management")) { cleanup(); resolve(); } };
    const exit = (code) => { cleanup(); reject(new Error(`CMS exited with ${code}`)); };
    child.stdout.on("data", data); child.once("exit", exit);
  });
}

test("CMS starts from a custom env file and signs in against a mocked Supabase", { timeout: 15000 }, async (t) => {
  const { project } = fixture(t);
  const password = "fixture-password";
  const account = { id: "fixture-account", email: "staff@example.test", name: "Fixture Staff", role: "admin", desk: null, active: true, status: "active", password_hash: hashPassword(password) };
  const headers = [];
  const mock = http.createServer((request, response) => {
    const url = new URL(request.url, "http://mock");
    const table = url.pathname.split("/").pop();
    headers.push(request.headers);
    response.setHeader("Content-Type", "application/json");
    if (request.method === "GET" && table === "ict_cms_users") {
      response.end(JSON.stringify(url.searchParams.get("select") === "id" ? [{ id: account.id }] : [account]));
      return;
    }
    response.end("[]");
  });
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  let child;
  t.after(async () => {
    if (child && child.exitCode === null) {
      child.kill();
    }
    mock.closeAllConnections();
    await new Promise((resolve) => mock.close(resolve));
  });
  const port = await availablePort();
  const envPath = path.join(project, "custom.env");
  write(project, "custom.env", `SUPABASE_URL=http://127.0.0.1:${mock.address().port}\nSUPABASE_SERVICE_ROLE_KEY=fixture-service-key\n`);
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("SUPABASE_") || key.startsWith("NEXT_PUBLIC_SUPABASE_") || key.startsWith("CMS_")) delete env[key];
  child = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], { cwd: project, env: { ...env, CMS_ENV_FILE: envPath, CMS_PORT: String(port), CMS_HOST: "127.0.0.1", NODE_ENV: "test" }, stdio: ["ignore", "pipe", "pipe"] });
  await waitForListening(child);
  const origin = `http://127.0.0.1:${port}`;
  const session = await fetch(`${origin}/api/session`);
  const before = await session.json();
  assert.equal(session.status, 200);
  assert.equal(before.signedIn, false);
  assert.equal(before.database.enabled, true);
  assert.equal(before.database.ok, true);
  assert.equal(before.database.reason, "");
  const login = await fetch(`${origin}/api/session`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: account.email, password }) });
  const result = await login.json();
  assert.equal(login.status, 200);
  assert.equal(result.user.email, account.email);
  assert.match(login.headers.get("set-cookie"), /HttpOnly/);
  assert.ok(result.token);
  const signed = await fetch(`${origin}/api/session`, { headers: { "X-CMS-Session": result.token } });
  assert.equal((await signed.json()).signedIn, true);
  assert.equal((await fetch(`${origin}/.env`)).status, 404);
  assert.ok(headers.length > 0);
  assert.ok(headers.every((header) => header.apikey === "fixture-service-key" && header.authorization === "Bearer fixture-service-key"));
});
