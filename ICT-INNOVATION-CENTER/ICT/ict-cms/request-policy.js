"use strict";

// Shared by the CMS queue and its counts so an officer never sees a total
// that advertises requests the queue will not let them open.
function canonicalDesk(desk) {
  return desk === "metrics" ? "webometrics" : desk;
}

function deskNeedsApproval(kind, desk, payload = {}) {
  if (kind === "portal-registration") return false;
  // Portal reports go directly to the Portal staff queue. The Dean/HOD/director view is
  // read-only; it is not a second approval gate.
  if (kind === "portal-ticket") return false;
  if (kind === "meeting-booking") return true;
  return desk === "innovation";
}

function outsidePaymentPending() {
  // Outside bookings no longer have a public payment gate. Keep this helper
  // for callers of the old policy API, but never hide a new booking because of
  // a legacy payment field.
  return false;
}

function hiddenFromDesk(row) {
  const payload = row.payload || {};
  return row.status === "new" && deskNeedsApproval(row.kind, row.desk, payload);
}

module.exports = { canonicalDesk, deskNeedsApproval, outsidePaymentPending, hiddenFromDesk };
