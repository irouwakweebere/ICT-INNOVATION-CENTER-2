"use strict";

/*
 * Public Portal issue catalogue.
 *
 * This module is deliberately limited to information the student needs to choose
 * a kind of help. Staff-only instructions and any account details belong in the
 * CMS, not in a public response or in the website server.
 */
const PORTAL_ISSUES = Object.freeze([
  { id: "access", label: "Cannot log in or access my account", summary: "" },
  { id: "profile", label: "Student profile", summary: "" },
  { id: "email", label: "Change of email address", summary: "" },
  { id: "level", label: "Upgrade of level", summary: "" },
  { id: "add-course", label: "Adding of course", summary: "" },
  { id: "drop-course", label: "Dropping of course", summary: "" },
  { id: "extra-unit", label: "Extra unit (Final Year)", summary: "" },
  { id: "late-registration", label: "Late course registration", summary: "" }
]);

module.exports = { PORTAL_ISSUES };
