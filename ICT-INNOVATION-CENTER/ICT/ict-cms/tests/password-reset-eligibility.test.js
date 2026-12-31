"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const root = path.join(__dirname, "..");

const accounts = new Map([
  ["pending@example.test", {
    id: "pending-user",
    email: "pending@example.test",
    active: true,
    status: "pending"
  }],
  ["active@example.test", {
    id: "active-user",
    email: "active@example.test",
    active: true,
    status: "active"
  }]
]);
const resetRows = new Map([
  ["pending-token", {
    token: "pending-token",
    user_id: "pending-user",
    used_at: null,
    expires_at: new Date(Date.now() + 60_000).toISOString()
  }]
]);
const dbPath = require.resolve(path.join(root, "db"));
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    findCmsUserByEmail: async (email) => accounts.get(email) || null,
    findCmsUserById: async (id) => [...accounts.values()].find((user) => user.id === id) || null,
    findPasswordReset: async (token) => resetRows.get(token) || null
  }
};

const auth = require(path.join(root, "auth"));

test("malformed CMS cookies are ignored safely", () => {
  assert.equal(auth.getCookie({ headers: { cookie: "ict_cms=%E0%A4%A" } }, auth.SESSION_COOKIE), "");
  assert.equal(auth.getCookie({ headers: { cookie: "other=ok; ict_cms=token" } }, auth.SESSION_COOKIE), "token");
});

test("pending registrations cannot request a password reset", async () => {
  assert.equal(await auth.findAccountForReset("pending@example.test"), null);
});

test("reset tokens issued before approval are rejected", async () => {
  const result = await auth.checkResetToken("pending-token");
  assert.equal(result.ok, false);
  assert.match(result.reason, /director/i);
});

test("active accounts remain eligible for password reset", async () => {
  assert.equal(
    (await auth.findAccountForReset("active@example.test")).id,
    "active-user"
  );
});
