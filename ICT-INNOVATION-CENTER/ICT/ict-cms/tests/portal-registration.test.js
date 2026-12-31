"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const root = path.join(__dirname, "..");
function mock(name, exports) {
  const file = require.resolve(path.join(root, name));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}
mock("db", {
  dbEnabled: () => true,
  listRequests: async () => [{
    id: "TEST-REG", kind: "portal-registration", desk: "portal", status: "new",
    payload: { fullName: "Test Student", registrationNumber: "2025/999999", title: "Student registration review" }
  }]
});
mock("auth", { readSession: async () => ({ email: "portal-officer@example.test", role: "editor", desk: "portal" }) });
mock("bridge", {});
const { handleApi } = require(path.join(root, "api"));
test("a pending registration is visible immediately to its Portal officer", async () => {
  const response = { writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
  await handleApi({ method: "GET", headers: { authorization: "Bearer test" } }, response, new URL("http://localhost/api/requests"));
  assert.equal(response.status, 200);
  assert.equal(response.body.requests.length, 1);
  assert.equal(response.body.requests[0].kind, "portal-registration");
  assert.equal(response.body.requests[0].needsApproval, false);
});
