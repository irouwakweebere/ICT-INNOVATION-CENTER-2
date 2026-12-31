"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const config = require("../bridge-config");
const bridge = require("../bridge");

const original = { url: config.url, token: config.token, fetch: global.fetch };

test.after(() => {
  config.url = original.url;
  config.token = original.token;
  global.fetch = original.fetch;
});

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

test("bridge preserves a Portal recipient refusal and Website Unit path", async () => {
  config.url = "http://website.test";
  config.token = "test-token";
  global.fetch = async () => json(403, {
    error: "Portal replies require a valid @unn.edu.ng address. Apply through the Website Unit at /?page=website.",
    code: "UNN_EMAIL_REQUIRED",
    websiteUnitPath: "/?page=website"
  });
  await assert.rejects(
    bridge.replyToDeskRequest("ICT-P-1", { message: "Review", to: "student@gmail.com" }),
    (error) => {
      assert.ok(error instanceof bridge.BridgeError);
      assert.equal(error.status, 403);
      assert.equal(error.code, "UNN_EMAIL_REQUIRED");
      assert.equal(error.websiteUnitPath, "/?page=website");
      assert.match(error.message, /Website Unit/);
      return true;
    }
  );
});

test("bridge preserves a missing-recipient response without hiding its guidance", async () => {
  config.url = "http://website.test";
  config.token = "test-token";
  global.fetch = async () => json(400, {
    error: "A student @unn.edu.ng address is required.",
    code: "UNN_EMAIL_REQUIRED",
    websiteUnitPath: "/?page=website"
  });
  await assert.rejects(
    bridge.replyToDeskRequest("ICT-P-1", { message: "Review" }),
    (error) => {
      assert.equal(error.status, 400);
      assert.equal(error.code, "UNN_EMAIL_REQUIRED");
      assert.equal(error.websiteUnitPath, "/?page=website");
      return true;
    }
  );
});

test("a real token refusal still produces actionable bridge guidance", async () => {
  config.url = "http://website.test";
  config.token = "wrong-token";
  global.fetch = async () => json(401, { error: "Not authorised." });
  await assert.rejects(
    bridge.replyToDeskRequest("ICT-P-1", { message: "Review" }),
    (error) => {
      assert.equal(error.code, "BAD_TOKEN");
      assert.match(error.message, /INTERNAL_BRIDGE_TOKEN/);
      return true;
    }
  );
});
