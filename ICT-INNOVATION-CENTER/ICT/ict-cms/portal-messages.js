"use strict";

/*
 * CMS-only starting messages for Portal staff.
 *
 * These are editable starting points for staff communication, not public API
 * data and not a payment workflow. The public website never imports this file.
 * A saved draft lives in the request payload and is never sent by this module.
 * In particular, this module deliberately contains no fee table or bank
 * account details; staff write any verified instruction themselves.
 */
const { PORTAL_ISSUES } = require("../portal-issue-config");

function ticketPayload(ticket) {
  return ticket && ticket.payload && typeof ticket.payload === "object" && !Array.isArray(ticket.payload)
    ? ticket.payload
    : (ticket && typeof ticket === "object" ? ticket : {});
}

function issueForTicket(ticket) {
  const payload = ticketPayload(ticket);
  const nestedIssue = payload.issue && typeof payload.issue === "object" ? payload.issue : {};
  const id = payload.issueId || nestedIssue.id || "";
  const configured = PORTAL_ISSUES.find((issue) => issue.id === id);
  if (configured) return { id: configured.id, label: configured.label, summary: configured.summary };
  // Never trust an amount or other private field embedded in an old request.
  return {
    id: String(id || "portal"),
    label: payload.issueLabel || nestedIssue.label || "Portal service",
    summary: ""
  };
}

function portalNextStepMessage(action, ticket) {
  const issue = issueForTicket(ticket);
  const payload = ticketPayload(ticket);
  const reference = (ticket && ticket.id) || payload.id || "";
  const received = `We have received your Portal request${issue.label ? ` about ${issue.label}` : ""}${reference ? ` (reference ${reference})` : ""}.`;
  const closing = [
    "Thank you for contacting the ICT Innovation Center.",
    "— ICT Team"
  ].join("\n");

  if (action === "visit") {
    return [
      "Hello,",
      "",
      received,
      "",
      "Please come to the ICT Innovation Center for resolution. Bring your student identification and any relevant documents.",
      "",
      closing
    ].join("\n");
  }

  if (action === "payment") {
    return [
      "Hello,",
      "",
      received,
      "",
      `An ICT officer needs to confirm the payment instruction for ${issue.label}.`,
      "Please wait for verified details from the Center before making any payment.",
      "",
      "This message is an instruction only, not a receipt or proof of payment. No payment has been initiated by this request.",
      "",
      closing
    ].join("\n");
  }

  if (action === "done") {
    return [
      "Hello,",
      "",
      received,
      "",
      "Your issue has been resolved. You may try the Portal again now.",
      "If you still need help, please contact the ICT Innovation Center.",
      "",
      closing
    ].join("\n");
  }

  throw Object.assign(new Error("Choose Visit required, Payment required, or Done."), { status: 400 });
}

function savedDraft(ticket, action) {
  const drafts = ticketPayload(ticket).drafts;
  if (!drafts || typeof drafts !== "object" || Array.isArray(drafts)) return null;
  const draft = drafts[action];
  if (!draft || typeof draft !== "object" || Array.isArray(draft)) return null;
  return draft;
}

function portalNextStepTemplates(ticket) {
  return Object.fromEntries(
    [["visit", "Visit required"], ["payment", "Payment required"], ["done", "Done"]].map(([action, label]) => {
      const draft = savedDraft(ticket, action);
      const message = draft && typeof draft.message === "string"
        ? draft.message
        : portalNextStepMessage(action, ticket);
      return [action, {
        action,
        label,
        message,
        to: draft && typeof draft.to === "string" ? draft.to : "",
        draft: draft ? { ...draft } : null
      }];
    })
  );
}

module.exports = {
  issueForTicket,
  portalNextStepMessage,
  portalNextStepTemplates,
  savedDraft
};
