"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const read = (name) => fs.readFileSync(path.join(__dirname, "..", name), "utf8");

test("public calendar and Portal expose loading placeholders without replacing the live status region", () => {
  const html = read("index.html");
  const app = read("app.js");
  const css = read("styles.css");
  assert.match(html, /id="calendar-grid"[^>]+aria-busy="false"/);
  assert.match(html, /id="calendar-loading-status"[^>]+role="status"[^>]+aria-live="polite"/);
  assert.match(html, /id="portal-identity-skeleton"[^>]+aria-busy="true"[^>]+hidden/);
  assert.match(html, /id="portal-lookup-status"[^>]+role="status"[^>]+aria-live="polite"/);
  assert.match(app, /const count = 42/);
  assert.match(app, /index < 42/);
  assert.match(app, /if \(requestId !== booking\.availabilityRequestId\) return/);
  assert.match(app, /if \(run !== portal\.lookupRun\) return/);
  assert.match(css, /\.calendar-grid \{ min-height: 296px; grid-auto-rows: 46px/);
  assert.match(css, /\.calendar-grid \{ min-height: 260px; grid-auto-rows: 40px/);
});

test("CMS views and detail loading are announced outside busy regions and ignore stale responses", () => {
  const html = read("ict-cms/index.html");
  const app = read("ict-cms/app.js");
  assert.match(html, /id="view-loading-status"[^>]+role="status"[^>]+aria-live="polite"/);
  assert.match(app, /viewLoads\.get\(view\) !== token/);
  assert.match(app, /if \(state\.detailId !== id \|\| !loadingOverlay\.isConnected\) return/);
  assert.match(app, /keepFilters: true/);
  assert.match(app, /aria-hidden/);
  assert.match(app, /event\.key === "Escape"/);
});

test("public and CMS reduced-motion preferences disable shimmer, handoff and progress motion", () => {
  for (const name of ["styles.css", "ict-cms/style.css"]) {
    const css = read(name);
    assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
    assert.match(css, /animation: none/);
    assert.match(css, /transition: none/);
    assert.match(css, /\.skeleton-line[^{}]*\{ background: #[0-9a-f]+; \}/);
  }
});
