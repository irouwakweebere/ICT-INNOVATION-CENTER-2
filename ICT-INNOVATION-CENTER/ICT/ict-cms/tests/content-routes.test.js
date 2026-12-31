"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const root = path.join(__dirname, "..");

function mock(name, exports) {
  const file = require.resolve(path.join(root, name));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
}

const blocks = new Map([["hero.title", { key: "hero.title", page: "home", label: "Hero title", hint: "Original", kind: "text", value: "Original title", published: true }]]);
const deleted = [];
const saved = [];
mock("db", {
  dbEnabled: () => true,
  listContent: async () => [...blocks.values()],
  upsertContent: async (block) => { blocks.set(block.key, block); saved.push(block); return [block]; },
  deleteContent: async (key) => { deleted.push(key); blocks.delete(key); },
  listUnits: async () => [], listServices: async () => [], listCourses: async () => [],
  upsertUnit: async (row) => { saved.push(row); return [row]; },
  upsertService: async (row) => { saved.push(row); return [row]; },
  upsertCourse: async (row) => { saved.push(row); return [row]; },
  deleteUnit: async (id) => deleted.push(`unit:${id}`),
  deleteService: async (id) => deleted.push(`service:${id}`),
  deleteCourse: async (id) => deleted.push(`course:${id}`)
});
mock("auth", { readSession: async () => ({ email: "admin@example.test", role: "admin" }) });
mock("bridge", {});
const { handleApi } = require(path.join(root, "api"));

async function call(method, route, body) {
  const bytes = body === undefined ? null : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  const request = { method, headers: { authorization: "Bearer test" }, async *[Symbol.asyncIterator]() { if (bytes) yield bytes; } };
  const response = { writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
  await handleApi(request, response, new URL(`http://localhost/api/${route}`));
  return response;
}

test("content allows hint-only changes and explicitly empty values", async () => {
  let response = await call("PUT", "content/hero.title", { hint: "Updated hint" });
  assert.equal(response.status, 200);
  assert.equal(response.body.block.value, "Original title");
  assert.equal(response.body.block.hint, "Updated hint");
  response = await call("PUT", "content/hero.title", { value: "" });
  assert.equal(response.status, 200);
  assert.equal(response.body.block.value, "");
  response = await call("PUT", "content/hero.title", { published: "false" });
  assert.equal(response.status, 400);
  assert.match(response.body.error, /true or false/i);
});

test("literal null is a bad CMS JSON body", async () => {
  const response = await call("PUT", "content/hero.title", "null");
  assert.equal(response.status, 400);
  assert.match(response.body.error, /valid JSON object/i);
});

test("collection DELETE routes delete instead of trying to save", async () => {
  for (const type of ["units", "services", "courses"]) {
    const response = await call("DELETE", `${type}/test-item`);
    assert.equal(response.status, 200);
    assert.equal(response.body.deleted, "test-item");
  }
  assert.deepEqual(deleted, ["unit:test-item", "service:test-item", "course:test-item"]);
});

test("collection publication flags must be booleans", async () => {
  for (const type of ["units", "services", "courses"]) {
    const response = await call("PUT", `${type}/test-item`, { name: "Test", published: "false" });
    assert.equal(response.status, 400);
    assert.match(response.body.error, /true or false/i);
  }
});

test("content deletion and collection saves remain available", async () => {
  const service = await call("PUT", "services/test-item", { name: "Service", fee: 1250.5, published: false });
  assert.equal(service.status, 200);
  assert.equal(service.body.service.fee, 1250.5);
  assert.equal(service.body.service.published, false);
  const deletion = await call("DELETE", "content/hero.title");
  assert.equal(deletion.status, 200);
  assert.equal(deletion.body.deleted, "hero.title");
  assert.equal(blocks.has("hero.title"), false);

  const course = await call("PUT", "courses/test-course", {
    name: "Robotics", fee: 1250.5, duration: "4 weeks", published: true
  });
  assert.equal(course.status, 200);
  assert.equal(course.body.course.fee_kobo, 125050);
  assert.equal(course.body.course.fee, 1250.5);
  assert.equal(course.body.course.name, "Robotics");

  for (const fee of [-1, "not-a-number", "Infinity"]) {
    const invalid = await call("PUT", "courses/test-course", { name: "Robotics", fee, published: true });
    assert.equal(invalid.status, 400);
    assert.match(invalid.body.error, /non-negative number/);
  }
});
