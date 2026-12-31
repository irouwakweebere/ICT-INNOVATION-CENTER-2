"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { resetLinkForRequest } = require("../api");

test("reset links use the CMS URL instead of a generic public-site URL", () => {
  const previousCmsUrl = process.env.CMS_PUBLIC_URL;
  const previousPublicUrl = process.env.PUBLIC_URL;
  process.env.CMS_PUBLIC_URL = "https://cms.example.test/";
  process.env.PUBLIC_URL = "https://public.example.test";

  try {
    const link = resetLinkForRequest({
      headers: { host: "localhost:4000" },
      socket: {}
    }, "abc123");
    assert.equal(link, "https://cms.example.test/?reset=abc123");
  } finally {
    if (previousCmsUrl === undefined) delete process.env.CMS_PUBLIC_URL;
    else process.env.CMS_PUBLIC_URL = previousCmsUrl;
    if (previousPublicUrl === undefined) delete process.env.PUBLIC_URL;
    else process.env.PUBLIC_URL = previousPublicUrl;
  }
});

test("reset links use the incoming CMS origin when no CMS URL is configured", () => {
  const previousCmsUrl = process.env.CMS_PUBLIC_URL;
  delete process.env.CMS_PUBLIC_URL;

  try {
    const link = resetLinkForRequest({
      headers: {
        host: "cms.example.test",
        "x-forwarded-proto": "https"
      },
      socket: {}
    }, "abc123");
    assert.equal(link, "https://cms.example.test/?reset=abc123");
  } finally {
    if (previousCmsUrl === undefined) delete process.env.CMS_PUBLIC_URL;
    else process.env.CMS_PUBLIC_URL = previousCmsUrl;
  }
});
