"use strict";

/**
 * ICT Innovation Center — client application.
 *
 * Sections:
 *   1. Helpers
 *   2. Page router (single-page views driven by ?page=…)
 *   3. Mobile navigation
 *   4. Unit carousel (hierarchical grid + directional flip)
 *   5. Meeting request flow
 *   6. Training registration
 *   7. Shared service-request forms
 *   8. Contact panel and page utilities
 */

/* -------------------------------------------------------------------------- */
/* 1. Helpers                                                                  */
/* -------------------------------------------------------------------------- */

const prefersReducedMotion = () =>
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const wait = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));

const motionTimers = new WeakMap();
function animateIn(element, className = "is-entering") {
  if (!element || prefersReducedMotion()) return;
  clearTimeout(motionTimers.get(element));
  element.classList.remove(className);
  void element.offsetWidth;
  element.classList.add(className);
  motionTimers.set(element, setTimeout(() => element.classList.remove(className), 240));
}

const busyButtons = new WeakMap();
function setButtonBusy(button, busy, label) {
  if (!button) return;
  if (busy) {
    if (!busyButtons.has(button)) {
      const width = button.getBoundingClientRect().width;
      busyButtons.set(button, { width, inlineWidth: button.style.width, html: label ? button.innerHTML : null });
      if (width) button.style.width = `${Math.ceil(width)}px`;
    }
    button.setAttribute("aria-busy", "true");
    if (label) button.textContent = label;
  } else {
    const original = busyButtons.get(button);
    if (original) {
      button.style.width = original.inlineWidth;
      if (original.html !== null) button.innerHTML = original.html;
    }
    busyButtons.delete(button);
    button.removeAttribute("aria-busy");
  }
}

function makeSkeleton(className = "skeleton-line") {
  const node = document.createElement("span");
  node.className = className;
  node.setAttribute("aria-hidden", "true");
  return node;
}

const currentYear = document.querySelector("#current-year");
if (currentYear) currentYear.textContent = new Date().getFullYear();

const SERVER_UNREACHABLE =
  "The website could not reach its server. Make sure it is running (node server.js), then try again.";

/*
 * Where the API lives.
 *
 * Normally the page and the API are served by the same Node process, so a
 * relative "/api/..." URL is correct. Two common development setups break that
 * assumption:
 *
 *   - the HTML is opened straight from disk (file://), where "/api/..." points
 *     at the file system;
 *   - the HTML is served by a static-only dev server such as VS Code Live
 *     Server on :5500, where "/api/..." hits that server and answers 404 HTML.
 *
 * Both look identical in the browser — "could not reach its server" — so the
 * address is worked out once, up front, by asking the current origin for
 * /api/health. If it does not answer as our server, fall back to the Node port.
 */
let apiBasePromise = null;

/** Ask an origin whether it is running our Node server. */
/**
 * True when this document has an opaque origin — a sandboxed iframe (a hosting
 * preview pane) or a `file://` page. Such a page cannot share cookies and its
 * requests are always cross-origin, so credentials must be omitted and the
 * desk session rides the `X-Desk-Session` token instead.
 */
function isOpaqueOrigin() {
  return window.location.protocol === "file:" || window.origin === "null" || window.location.origin === "null";
}

/** This page's origin as a usable base URL, or "" when it has none. */
function pageOrigin() {
  const origin = window.location.origin;
  return !origin || origin === "null" ? "" : origin;
}

async function probeServer(origin) {
  try {
    // Always an absolute URL in explicit CORS mode. A sandboxed preview frame
    // (and a file:// page) has an opaque origin, where a bare "" base would
    // make the request "same-origin" and the browser would refuse it outright.
    const base = origin || pageOrigin() || window.location.href.replace(/[?#].*$/, "");
    const response = await fetch(`${base}/api/health`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
      mode: "cors",
      credentials: "omit"
    });
    if (!response.ok) return false;
    const body = await response.json().catch(() => null);
    return Boolean(body && body.service === "ict-innovation-center");
  } catch {
    return false;
  }
}

async function resolveApiBase() {
  if (!apiBasePromise) {
    apiBasePromise = (async () => {
      /*
       * This is a live site: every answer comes from the server and its stored
       * records. A page opened from disk has no origin, so it can never hold a
       * session — it is told so plainly rather than being given a fake copy.
       */
      if (window.location.protocol === "file:") {
        console.warn("[ICT] Opened from disk — the site needs its server.");
        return "";
      }

      // 1. Served by node server.js — the normal case.
      //    Return the absolute origin, so the URL stays same-origin for the
      //    proxy host yet is never resolved against an opaque frame origin.
      if (await probeServer("")) return pageOrigin();

      // 2. A static dev server (Live Server) — try the Node port.
      const host = window.location.hostname || "localhost";
      const fallback = `http://${host}:3000`;
      if (await probeServer(fallback)) {
        console.info(`[ICT] API not served from this origin; using ${fallback}`);
        return fallback;
      }

      // 3. No server anywhere. Requests fail with the real reason; nothing is
      //    faked in the browser.
      console.warn("[ICT] No server answered. Start it with: node server.js");
      return "";
    })();
  }
  return apiBasePromise;
}

/** Resolve a "/api/..." path against whichever origin hosts the API. */
async function apiUrl(path) {
  const base = await resolveApiBase();
  return `${base}${path}`;
}

/** fetch() against the API. There is no local fallback: this is a live site. */
async function apiFetch(path, options = {}) {
  // Settle where the API lives first, so the very first call already knows.
  await resolveApiBase();
  return fetch(await apiUrl(path), {
    // A page opened from disk, or framed without same-origin, cannot share
    // cookies; everything else may.
    credentials: isOpaqueOrigin() ? "omit" : "include",
    ...options
  });
}

async function readJsonResponse(response) {
  const text = await response.text();
  if (!text || !text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    if (!response.ok || response.status >= 400) throw new Error(SERVER_UNREACHABLE);
    throw new Error("The server returned an unexpected response. Please try again.");
  }
}

async function postJson(url, body) {
  // One quiet retry covers a server that is restarting between requests.
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await postJsonOnce(url, body);
    } catch (error) {
      if (error.message !== SERVER_UNREACHABLE || attempt >= 1) throw error;
      await wait(1200);
    }
  }
}

async function postJsonOnce(url, body) {
  let response;
  try {
    response = await apiFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
  } catch {
    // fetch() itself rejects when nothing answers at all.
    throw new Error(SERVER_UNREACHABLE);
  }
  const result = await readJsonResponse(response);
  if (!response.ok || !result) {
    const error = new Error((result && result.error) || "We couldn’t send your request. Please try again.");
    // Keep the server's recovery guidance on the error for callers that can use it.
    error.status = response.status;
    error.payload = result || null;
    throw error;
  }
  return result;
}

function setStatus(element, message, state = "") {
  if (!element) return;
  element.textContent = message;
  element.className = `form-status${state ? ` ${state}` : ""}`;
}

function setStatusWithRetry(element, message, retry) {
  if (!element) return;
  setStatus(element, "", "error");
  element.append(message, " ");
  const button = document.createElement("button");
  button.type = "button";
  button.className = "text-button";
  button.textContent = "Try again";
  button.addEventListener("click", retry, { once: true });
  element.appendChild(button);
}

let meetingToastTimer = null;

function hideMeetingToast() {
  const toast = document.querySelector("#meeting-toast");
  if (!toast) return;
  clearTimeout(meetingToastTimer);
  toast.classList.remove("is-visible");
  toast.hidden = true;
}

function showMeetingToast(message) {
  const toast = document.querySelector("#meeting-toast");
  const text = document.querySelector("#meeting-toast-message");
  if (!toast || !text) return;
  clearTimeout(meetingToastTimer);
  text.textContent = message;
  toast.hidden = false;
  toast.classList.add("is-visible");
  meetingToastTimer = window.setTimeout(hideMeetingToast, 8000);
}

document.querySelector("[data-dismiss-meeting-toast]")?.addEventListener("click", hideMeetingToast);

/* -------------------------------------------------------------------------- */
/* 2. Page router                                                              */
/* -------------------------------------------------------------------------- */

const PAGE_TITLES = {
  home: null,
  about: "About us",
  innovation: "Innovation Unit",
  meeting: "Meeting request",
  "id-card": "UNN ID card",
  website: "Website Unit",
  webometrics: "Webometrics Unit",
  training: "Training",
  software: "Software Unit",
  hardware: "Hardware Unit",
  customer: "Customer Service",
  networking: "Networking Unit",
  portal: "Portal Unit"
};

const pageViews = Object.fromEntries(
  Object.entries({
    home: "#home-view",
    about: "#about-view",
    innovation: "#innovation-view",
    meeting: "#meeting-view",
    "id-card": "#id-card-view",
    website: "#website-view",
    webometrics: "#webometrics-view",
    training: "#training-view",
    software: "#software-view",
    hardware: "#hardware-view",
    customer: "#customer-view",
    networking: "#networking-view",
    portal: "#portal-view"
  }).map(([name, selector]) => [name, document.querySelector(selector)])
);

function currentPage() {
  const page = new URLSearchParams(window.location.search).get("page");
  return Object.hasOwn(pageViews, page) ? page : "home";
}

function updateDocumentTitle(page) {
  const section = PAGE_TITLES[page];
  document.title = section
    ? `${section} | ICT Innovation Center`
    : "ICT Innovation Center | University of Nigeria, Nsukka";
}

function showPage(page, { push = true, focusHeading = true } = {}) {
  if (!Object.hasOwn(pageViews, page) || !pageViews[page]) return;
  const wasHidden = pageViews[page].hidden;

  Object.entries(pageViews).forEach(([name, view]) => {
    if (view) view.hidden = name !== page;
  });
  if (wasHidden) animateIn(pageViews[page]);

  if (push) {
    const url = new URL(window.location.href);
    if (page === "home") url.searchParams.delete("page");
    else url.searchParams.set("page", page);
    window.history.pushState({ page }, "", `${url.pathname}${url.search}${url.hash}`);
  }

  updateDocumentTitle(page);
  window.scrollTo({ top: 0 });

  if (page === "portal") portalEnter();

  if (focusHeading) {
    const heading = pageViews[page].querySelector("h1");
    if (heading) {
      heading.setAttribute("tabindex", "-1");
      heading.focus({ preventScroll: true });
    }
  }
}

function goToSection(selector) {
  showPage("home", { push: true, focusHeading: false });
  window.requestAnimationFrame(() => {
    window.requestAnimationFrame(() => {
      const section = document.querySelector(selector);
      if (!section) return;
      const headerOffset = 92;
      const top = section.getBoundingClientRect().top + window.scrollY - headerOffset;
      window.scrollTo({ top, behavior: prefersReducedMotion() ? "auto" : "smooth" });
    });
  });
}

// The unit carousel also uses data-page="first"/"second" as a state marker.
// Only real links and buttons are navigation controls; binding the grid itself
// would make any click inside a unit card open a nonexistent "first" view.
document.querySelectorAll("a[data-page], button[data-page]").forEach((control) => {
  control.addEventListener("click", (event) => {
    event.preventDefault();
    const page = control.dataset.page;

    if (page === "home") {
      // The logo and "back to home" links return to the top of the homepage;
      // unit-level links jump straight to the services grid.
      const returnsToTop = control.matches(".brand, .back-link");
      if (returnsToTop) {
        showPage("home", { focusHeading: false });
        closeNav();
        return;
      }
      goToSection("#units");
      return;
    }

    resetMeetingFlow();
    // Looked up here rather than at module scope: this handler is bound before
    // the training section's constants are declared, and reading the element
    // lazily cannot fall into that temporal dead zone.
    const registration = document.querySelector("#training-registration");
    if (registration) registration.hidden = true;
    closeNav();
    showPage(page);
  });
});

document.querySelectorAll('a[href="#units"]').forEach((link) => {
  link.addEventListener("click", (event) => {
    const selector = link.getAttribute("href");
    if (!selector) return;
    event.preventDefault();
    closeNav();
    goToSection(selector);
  });
});

window.addEventListener("popstate", () => showPage(currentPage(), { push: false }));

/* -------------------------------------------------------------------------- */
/* 3. Mobile navigation                                                        */
/* -------------------------------------------------------------------------- */

const navToggle = document.querySelector("#nav-toggle");
const siteNav = document.querySelector("#site-nav");

function setNavOpen(open) {
  if (!navToggle || !siteNav) return;
  navToggle.setAttribute("aria-expanded", String(open));
  siteNav.classList.toggle("is-open", open);
  document.body.classList.toggle("nav-open", open);
}

function closeNav() {
  setNavOpen(false);
}

if (navToggle && siteNav) {
  navToggle.addEventListener("click", () => {
    setNavOpen(navToggle.getAttribute("aria-expanded") !== "true");
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeNav();
  });
  document.addEventListener("click", (event) => {
    if (!document.body.classList.contains("nav-open")) return;
    if (siteNav.contains(event.target) || navToggle.contains(event.target)) return;
    closeNav();
  });
  window.addEventListener("resize", () => {
    if (window.innerWidth > 900) closeNav();
  });
}

/* -------------------------------------------------------------------------- */
/* 4. Unit carousel                                                            */
/* -------------------------------------------------------------------------- */

const unitGrid = document.querySelector("#unit-grid");
const unitCards = unitGrid ? [...unitGrid.querySelectorAll("[data-unit-card]:not([data-unit-unpublished])")] : [];
const unitPageLabel = document.querySelector("#unit-page-label");
const unitPreviousButton = document.querySelector("#unit-page-previous");
const unitNextButton = document.querySelector("#unit-page-next");

const UNITS_PER_PAGE = 5;
const TOTAL_PAGES = Math.max(1, Math.ceil(unitCards.length / UNITS_PER_PAGE));
const FLIP_DURATION_MS = 340;
const FLIP_STAGGER_MS = 45;

let unitPage = 0;
let unitTransitioning = false;

function renderUnitPage() {
  const pageOf = (index) => Math.floor(index / UNITS_PER_PAGE);
  unitCards.forEach((card, index) => {
    card.hidden = pageOf(index) !== unitPage;
  });

  unitGrid.dataset.page = unitPage === 0 ? "first" : "second";

  if (unitPage === 0) {
    unitPageLabel.textContent = "View other units";
    unitPreviousButton.hidden = true;
    unitNextButton.hidden = TOTAL_PAGES === 1;
  } else {
    unitPageLabel.textContent = "View first units";
    unitPreviousButton.hidden = false;
    unitNextButton.hidden = unitPage === TOTAL_PAGES - 1;
  }

}

/**
 * Stagger cards in the direction of travel: the far edge starts first so the
 * flip reads as a wave moving right-to-left (next) or left-to-right (previous).
 */
function applyFlipOrder(cards, direction) {
  const ordered = cards
    .map((card) => ({ card, rect: card.getBoundingClientRect() }))
    .sort((a, b) => {
      const rowDifference = Math.round(a.rect.top) - Math.round(b.rect.top);
      if (Math.abs(rowDifference) > 4) return rowDifference;
      return direction === "next" ? b.rect.left - a.rect.left : a.rect.left - b.rect.left;
    });

  ordered.forEach(({ card }, index) => {
    card.style.setProperty("--flip-order", String(index));
  });
}

function setUnitControlsDisabled(disabled) {
  unitPreviousButton.disabled = disabled;
  unitNextButton.disabled = disabled;
  unitGrid.setAttribute("aria-busy", String(disabled));
}

async function changeUnitPage(targetPage) {
  if (!unitGrid || unitTransitioning) return;
  if (targetPage === unitPage || targetPage < 0 || targetPage >= TOTAL_PAGES) return;

  const direction = targetPage > unitPage ? "next" : "previous";
  unitTransitioning = true;
  setUnitControlsDisabled(true);

  if (prefersReducedMotion()) {
    unitPage = targetPage;
    renderUnitPage();
    unitTransitioning = false;
    setUnitControlsDisabled(false);
    (targetPage === 0 ? unitNextButton : unitPreviousButton).focus();
    return;
  }

  const outgoing = unitCards.filter((card) => !card.hidden);
  applyFlipOrder(outgoing, direction);
  unitGrid.dataset.direction = direction;
  unitGrid.dataset.phase = "leaving";
  await wait(FLIP_DURATION_MS + (outgoing.length - 1) * FLIP_STAGGER_MS + 40);

  unitPage = targetPage;
  renderUnitPage();

  const incoming = unitCards.filter((card) => !card.hidden);
  applyFlipOrder(incoming, direction);
  unitGrid.dataset.phase = "entering";
  void unitGrid.offsetWidth; // flush the entering transform before animating in
  unitGrid.dataset.phase = "settling";
  await wait(FLIP_DURATION_MS + (incoming.length - 1) * FLIP_STAGGER_MS + 60);

  unitGrid.dataset.phase = "idle";
  unitTransitioning = false;
  setUnitControlsDisabled(false);
  (targetPage === 0 ? unitNextButton : unitPreviousButton).focus();
}

if (unitGrid && unitCards.length) {
  unitPreviousButton.addEventListener("click", () => changeUnitPage(unitPage - 1));
  unitNextButton.addEventListener("click", () => changeUnitPage(unitPage + 1));
  unitGrid.dataset.direction = "next";
  renderUnitPage();
}

/* -------------------------------------------------------------------------- */
/* 5. Meeting request flow                                                     */
/* -------------------------------------------------------------------------- */

const meetingForm = document.querySelector("#meeting-form");
const meetingTypeInput = document.querySelector("#meeting-type");
const locationField = document.querySelector(".location-field");
const locationInput = locationField ? locationField.querySelector("input") : null;
const meetingStatus = document.querySelector("#meeting-status");
const meetingTypeLabel = document.querySelector("#meeting-form-type");

const MEETING_TYPE_COPY = {
  facility: {
    label: "FACILITY MEETING",
    title: "Choose a meeting date",
    hasVenues: true,
    hours: "",
    note: ""
  },
  outside: {
    label: "OUTSIDE MEETING",
    title: "Choose a meeting date",
    hasVenues: false,
    hours: "",
    note: ""
  }
};

/*
 * A booking is a real interval now, so the page keeps the two clock values and
 * checks them before submitting. The server checks again — this is only so the
 * visitor sees the problem while they are still on the field.
 */
const BOOKING_OPENS = 8 * 60;
const BOOKING_CLOSES = 18 * 60;
const BOOKING_MIN_MINUTES = 15;
// No ceiling on length, only on the hours the Centre is open.
const BOOKING_MAX_MINUTES = BOOKING_CLOSES - BOOKING_OPENS;

function minutesOf(value) {
  const match = String(value || "").match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}

/** Minutes after midnight back into the "HH:MM" a time field posts. */
function clockLabel24(minutes) {
  const total = ((Number(minutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

function clockLabel12(minutes) {
  const total = ((minutes % 1440) + 1440) % 1440;
  const hour = Math.floor(total / 60);
  const minute = total % 60;
  const suffix = hour >= 12 ? "PM" : "AM";
  const twelve = hour % 12 === 0 ? 12 : hour % 12;
  return `${twelve}:${String(minute).padStart(2, "0")} ${suffix}`;
}

/** The frame the visitor has typed, or { error } saying what is wrong. */
function chosenFrame(checkClash = true) {
  const start = minutesOf(meetingStartInput && meetingStartInput.value);
  const end = minutesOf(meetingEndInput && meetingEndInput.value);

  if (start === null || end === null) return { error: "Type the time it starts and the time it ends." };
  if (end <= start) return { error: "The end time has to be after the start time." };

  const length = end - start;
  if (length < BOOKING_MIN_MINUTES) return { error: "A meeting has to be at least 15 minutes long." };
  // No upper limit on length: a meeting that runs most of the working day is a
  // real thing to book (and an outside visit more so), so the only wall is the
  // hours the Centre is open.
  if (start < BOOKING_OPENS || end > BOOKING_CLOSES) {
    return { error: "Choose a time within the available hours." };
  }

  // Overlap with anything already held that day.
  const day = booking.days.find((entry) => entry.date === booking.selectedDate);
  const clash = checkClash && ((day && day.bus) || []).find((busy) => start < busy.end && busy.start < end);
  if (clash) {
    return { error: `${clash.label} is already booked. Choose a frame that does not overlap it.` };
  }

  return { start, end, label: `${clockLabel12(start)} – ${clockLabel12(end)}` };
}

const booking = {
  type: "facility",
  // Which room the calendar is showing. Empty until the visitor picks one.
  venue: "",
  venues: [],
  days: [],
  today: "",
  monthIndex: 0,
  months: [],
  // Every day this booking covers. A programme can run for several days, and
  // each day gets its own Zoom room once the booking is accepted.
  selectedDates: [],
  selectedDate: "",
  selectedTime: "",
  dayOverrides: new Map(),
  availabilityRequestId: 0,
  loading: false
};

const calendarGrid = document.querySelector("#calendar-grid");
const calendarMonth = document.querySelector("#calendar-month");
const calendarPrev = document.querySelector("#calendar-prev");
const calendarNext = document.querySelector("#calendar-next");
const bookingTitle = document.querySelector("#booking-title");
const bookingHours = document.querySelector("#booking-hours");
const bookingTimes = document.querySelector("#booking-times");
const bookingDay = document.querySelector("#booking-day");
const bookingNote = document.querySelector("#booking-note");
const meetingDateInput = document.querySelector("#meeting-date");
const meetingStartInput = document.querySelector("#meeting-start");
const meetingEndInput = document.querySelector("#meeting-end");
const timeFrameNote = document.querySelector("#time-frame-note");
const busyList = document.querySelector("#busy-list");
const busyHeading = document.querySelector("#busy-heading");
const venuePicker = document.querySelector("#venue-picker");
const venueSelect = document.querySelector("#meeting-venue");
const venueNote = document.querySelector("#venue-note");
const bookingCalendar = document.querySelector("#booking-calendar");

/**
 * Show the room picker for a section that has rooms, and keep the calendar in
 * step with it.
 *
 * The rooms come from the server's own list (the same list the clash check
 * uses), so the page can never offer a room the server would reject.
 */
function renderVenuePicker(section) {
  if (!venuePicker || !venueSelect) return;

  const venues = (section && section.venues) || [];
  if (!venues.length) {
    venuePicker.hidden = true;
    if (venueNote) venueNote.textContent = "";
    return;
  }

  venuePicker.hidden = false;
  // The picker follows the booking's own state, not the server's echo of the
  // last room asked about. Reading the echo first is what left the dropdown on
  // "Conference Room" after a send while the calendar below it was reset.
  const current = booking.venue || "";
  venueSelect.replaceChildren();

  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = "Select a venue";
  if (!current) placeholder.selected = true;
  venueSelect.appendChild(placeholder);

  for (const venue of venues) {
    const option = document.createElement("option");
    option.value = venue.id;
    option.textContent = venue.label;
    if (venue.id === current) option.selected = true;
    venueSelect.appendChild(option);
  }

  if (venueNote) venueNote.textContent = "";
}

venueSelect?.addEventListener("change", () => {
  const venue = venueSelect.value;
  booking.venue = venue;

  // Changing rooms resets the day and the frame: the days that are free are
  // different for the other room, so keeping a choice across the switch would
  // be showing the visitor a date the new room may not have.
  booking.selectedDates = [];
  booking.selectedDate = "";
  booking.selectedTime = "";
  booking.dayOverrides.clear();
  renderSelectedDays();
  if (meetingDateInput) meetingDateInput.value = "";
  if (bookingTimes) bookingTimes.hidden = true;
  calendarGrid?.querySelectorAll(".calendar-day").forEach((cell) => cell.classList.remove("is-selected", "is-focus"));
  if (timeFrameNote) {
    timeFrameNote.textContent = "";
    timeFrameNote.className = "time-frame-note";
  }

  if (venue) {
    if (venueNote) venueNote.textContent = "";
    loadAvailability(booking.type, venue);
  } else {
    booking.venues = [];
    loadAvailability(booking.type, "");
  }
});


const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December"
];

function monthKey(dateString) {
  return String(dateString).slice(0, 7);
}

function monthLabel(key) {
  const [year, month] = key.split("-");
  return `${MONTH_NAMES[Number(month) - 1]} ${year}`;
}

function dayLabel(dateString) {
  return new Date(`${dateString}T12:00:00Z`).toLocaleDateString("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: "UTC"
  });
}

function calendarLoading(loading, message = "") {
  if (calendarGrid) calendarGrid.setAttribute("aria-busy", String(loading));
  const status = document.querySelector("#calendar-loading-status");
  if (status) status.textContent = message;
}

function renderCalendarSkeleton() {
  if (!calendarGrid) return;
  calendarGrid.replaceChildren();
  const fragment = document.createDocumentFragment();
  const month = booking.months[booking.monthIndex];
  const [year, number] = month ? month.split("-").map(Number) : [new Date().getFullYear(), new Date().getMonth() + 1];
  const leading = (new Date(Date.UTC(year, number - 1, 1)).getUTCDay() + 6) % 7;
  const days = new Date(Date.UTC(year, number, 0)).getUTCDate();
  const count = 42;
  for (let index = 0; index < count; index += 1) {
    const cell = makeSkeleton(index < leading || index >= leading + days ? "calendar-blank" : "calendar-skeleton skeleton-cell");
    fragment.append(cell);
  }
  calendarGrid.append(fragment);
  calendarLoading(true, "Loading available days…");
}

/** Load the availability window for the selected section. */
async function loadAvailability(type, venue = booking.venue) {
  /*
   * A facility booking is per room, so the calendar cannot be drawn until the
   * visitor has said which room — but the list of rooms still has to come from
   * the server, so the request is made either way. Without a room the page
   * keeps the calendar locked and shows the picker; with one it draws that
   * room's calendar.
   */
  const section = MEETING_TYPE_COPY[type];
  const needsVenue = Boolean(section && section.hasVenues);

  const requestId = ++booking.availabilityRequestId;
  booking.loading = true;
  renderCalendarSkeleton();

  try {
    const params = new URLSearchParams({ type, days: "120" });
    if (venue) params.set("venue", venue);
    const response = await apiFetch(`/api/meetings/availability?${params.toString()}`, {
      headers: { Accept: "application/json" }
    });
    const data = await readJsonResponse(response);
    // A slower response for another room must never overwrite this calendar.
    if (requestId !== booking.availabilityRequestId) return;
    if (!response.ok || !data || !Array.isArray(data.days)) {
      throw new Error((data && data.error) || "The calendar could not be loaded.");
    }

    // The rooms come first: they are what the picker offers and what the
    // calendar below is filtered by.
    booking.venues = (data.section && data.section.venues) || [];
    booking.today = data.today || data.from;

    if (needsVenue && !venue) {
      // No room chosen yet: offer the rooms and hold the calendar.
      booking.days = [];
      booking.months = [];
      renderVenuePicker(data.section);
      if (calendarGrid) {
        calendarGrid.innerHTML = "";
        const line = document.createElement("p");
        line.className = "calendar-loading";
        line.textContent = "Pick a venue above to see which days it is free.";
        calendarGrid.append(line);
      }
      if (bookingCalendar) bookingCalendar.classList.add("is-locked");
      if (calendarMonth) calendarMonth.textContent = "—";
      if (calendarPrev) calendarPrev.disabled = true;
      if (calendarNext) calendarNext.disabled = true;
      if (bookingTimes) bookingTimes.hidden = true;
      return;
    }

    if (bookingCalendar) bookingCalendar.classList.remove("is-locked");
    if (data.section && data.section.venue) booking.venue = data.section.venue;
    renderVenuePicker(data.section);
    const visibleMonth = booking.months[booking.monthIndex];
    booking.days = data.days;
    booking.months = [...new Set(data.days.map((day) => monthKey(day.date)))];
    booking.monthIndex = Math.max(0, booking.months.indexOf(visibleMonth));
    renderCalendar();
    if (booking.selectedDates.length) {
      renderSelectedDays();
      refreshTimeFrameNote();
    }
  } catch (error) {
    if (requestId !== booking.availabilityRequestId) return;
    if (calendarGrid) {
      // Build the node instead of interpolating the message into markup: the
      // text is canned today, but this was the only place in the file that put
      // a server string through innerHTML, and one refactor would make it a hole.
      calendarGrid.textContent = "";
      const line = document.createElement("p");
      line.className = "calendar-loading is-error";
      line.textContent = (error && error.message) || "The calendar could not be loaded.";
      calendarGrid.append(line);
    }
  } finally {
    if (requestId === booking.availabilityRequestId) {
      booking.loading = false;
      calendarLoading(false);
    }
  }
}

function renderCalendar() {
  if (!calendarGrid) return;
  const wasLoading = Boolean(calendarGrid.querySelector(".calendar-skeleton"));

  const key = booking.months[booking.monthIndex];
  if (calendarMonth) calendarMonth.textContent = key ? monthLabel(key) : "—";
  if (calendarPrev) calendarPrev.disabled = booking.monthIndex <= 0;
  if (calendarNext) calendarNext.disabled = booking.monthIndex >= booking.months.length - 1;

  calendarGrid.innerHTML = "";
  const days = booking.days.filter((day) => monthKey(day.date) === key);

  if (!days.length) {
    calendarGrid.innerHTML = `<p class="calendar-loading">No bookable days in this month.</p>`;
    return;
  }

  const [year, month] = key.split("-").map(Number);
  const leading = (new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7;
  for (let index = 0; index < leading; index += 1) {
    const blank = document.createElement("span");
    blank.className = "calendar-blank";
    calendarGrid.appendChild(blank);
  }

  for (const day of days) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "calendar-day";
    button.dataset.date = day.date;
    button.setAttribute("role", "gridcell");
    button.innerHTML = `<span class="calendar-day-number">${Number(day.date.slice(8, 10))}</span><span class="calendar-day-dot" aria-hidden="true"></span>`;

    // A day is free when nothing is held, full when no usable frame is left.
    const state = day.full ? "full" : (day.bus || []).length ? "partial" : "free";
    button.classList.add(`is-${state}`);
    button.disabled = Boolean(day.full);
    const freeText = day.full
      ? "fully booked"
      : (day.bus || []).length
        ? `${day.freeHours} hour${day.freeHours === 1 ? "" : "s"} still open`
        : "fully open";
    button.setAttribute("aria-label", `${dayLabel(day.date)} — ${freeText}`);
    if (booking.selectedDates.includes(day.date)) button.classList.add("is-selected");
    if (day.date === booking.selectedDate) button.classList.add("is-focus");
    calendarGrid.appendChild(button);
  }
  for (let index = leading + days.length; index < 42; index += 1) {
    const blank = document.createElement("span");
    blank.className = "calendar-blank";
    blank.setAttribute("aria-hidden", "true");
    calendarGrid.appendChild(blank);
  }
  if (wasLoading) animateIn(calendarGrid, "is-handoff");
}

calendarPrev?.addEventListener("click", () => {
  booking.monthIndex = Math.max(0, booking.monthIndex - 1);
  renderCalendar();
});

calendarNext?.addEventListener("click", () => {
  booking.monthIndex = Math.min(booking.months.length - 1, booking.monthIndex + 1);
  renderCalendar();
});

calendarGrid?.addEventListener("click", (event) => {
  const button = event.target.closest(".calendar-day");
  if (!button || button.disabled) return;

  const date = button.dataset.date;
  const already = booking.selectedDates.includes(date);

  // Tapping a day adds it; tapping it again takes it away. A one-day booking is
  // just a list with one date in it, so there is no mode to get stuck in.
  booking.selectedDates = already
    ? booking.selectedDates.filter((entry) => entry !== date)
    : [...booking.selectedDates, date].sort();
  if (already) booking.dayOverrides.delete(date);
  promoteSingleDayOverride();

  // The frame fields describe the day being worked on: the last one tapped.
  booking.selectedDate = booking.selectedDates.includes(date)
    ? date
    : booking.selectedDates[booking.selectedDates.length - 1] || "";
  booking.selectedTime = "";
  if (meetingDateInput) meetingDateInput.value = booking.selectedDate;

  calendarGrid.querySelectorAll(".calendar-day").forEach((cell) => {
    cell.classList.toggle("is-selected", booking.selectedDates.includes(cell.dataset.date));
    // The day whose times are being typed is marked once, so the two ideas are
    // not confused: several days chosen, one of them being edited.
    cell.classList.toggle("is-focus", cell.dataset.date === booking.selectedDate);
  });

  renderSelectedDays();
  if (booking.selectedDate) {
    renderTimeFrame();
    setStatus(meetingStatus, "");
  } else if (bookingTimes) {
    bookingTimes.hidden = true;
  }
});

/**
 * The list of chosen days, under the calendar.
 *
 * One row per day, each with its own time frame, because a four-day programme
 * rarely runs 9–1 on every single day. The rows are built from
 * `booking.selectedDates`, so adding or removing a day rebuilds them, and the
 * times already typed are kept rather than thrown away.
 */
const dayPicker = document.querySelector("#selected-days");
const dayPickerList = document.querySelector("#selected-days-list");

function promoteSingleDayOverride() {
  if (booking.selectedDates.length !== 1) return;
  const date = booking.selectedDates[0];
  const override = booking.dayOverrides.get(date);
  if (!override) return;
  if (override.start !== undefined) meetingStartInput.value = override.start;
  if (override.end !== undefined) meetingEndInput.value = override.end;
  booking.dayOverrides.delete(date);
}

function dayFrameIssue(date, start, end) {
  if (start === null || end === null) return "Enter both times.";
  if (end <= start) return "End must be after start.";
  if (end - start < BOOKING_MIN_MINUTES) return "At least 15 minutes required.";
  if (start < BOOKING_OPENS || end > BOOKING_CLOSES) return "Choose a time within the available hours.";
  const day = booking.days.find((entry) => entry.date === date);
  const clash = ((day && day.bus) || []).find((busy) => start < busy.end && busy.start < end);
  return clash ? `Already booked ${clash.label}. Choose another time.` : "";
}

function updateDayWarning(row, date) {
  const start = minutesOf(row.querySelector('[data-field="start"]')?.value);
  const end = minutesOf(row.querySelector('[data-field="end"]')?.value);
  const warning = row.querySelector(".selected-day-warning");
  if (warning) warning.textContent = dayFrameIssue(date, start, end);
}

function renderSelectedDays() {
  if (!dayPicker || !dayPickerList) return;
  const dates = booking.selectedDates;
  dayPicker.hidden = dates.length === 0;
  dayPickerList.innerHTML = "";

  if (!dates.length) return;

  const single = dates.length === 1;
  const count = document.querySelector("#selected-days-count");
  if (count) {
    count.textContent = single
      ? dayLabel(dates[0])
      : `${dates.length} days · ${dayLabel(dates[0])} to ${dayLabel(dates[dates.length - 1])}`;
  }

  for (const date of dates) {
    const row = document.createElement("li");
    row.className = "selected-day";
    row.dataset.date = date;

    const label = document.createElement("span");
    label.className = "selected-day-name";
    label.textContent = dayLabel(date);

    const times = document.createElement("span");
    times.className = "selected-day-times";
    // A day already given its own frame shows it; the rest inherit the frame
    // typed above until someone edits them.
    times.textContent = "";

    if (!single) {
      const override = booking.dayOverrides.get(date) || {};
      const start = document.createElement("input");
      start.type = "time";
      start.className = "selected-day-time";
      start.min = "08:00";
      start.max = "18:00";
      start.step = "900";
      start.dataset.field = "start";
      start.dataset.date = date;
      start.value = override.start ?? (meetingStartInput && meetingStartInput.value) ?? "09:00";
      start.setAttribute("aria-label", `Start time for ${dayLabel(date)}`);

      const dash = document.createElement("span");
      dash.className = "selected-day-dash";
      dash.textContent = "→";
      dash.setAttribute("aria-hidden", "true");

      const end = document.createElement("input");
      end.type = "time";
      end.className = "selected-day-time";
      end.min = "08:00";
      end.max = "18:00";
      end.step = "900";
      end.dataset.field = "end";
      end.dataset.date = date;
      end.value = override.end ?? (meetingEndInput && meetingEndInput.value) ?? "13:00";
      end.setAttribute("aria-label", `End time for ${dayLabel(date)}`);

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "selected-day-remove";
      remove.textContent = "Remove";
      remove.setAttribute("aria-label", `Remove ${dayLabel(date)}`);
      remove.addEventListener("click", () => {
        booking.selectedDates = booking.selectedDates.filter((entry) => entry !== date);
        booking.dayOverrides.delete(date);
        promoteSingleDayOverride();
        booking.selectedDate = booking.selectedDates[booking.selectedDates.length - 1] || "";
        if (meetingDateInput) meetingDateInput.value = booking.selectedDate;
        calendarGrid?.querySelectorAll(".calendar-day").forEach((cell) => {
          cell.classList.toggle("is-selected", booking.selectedDates.includes(cell.dataset.date));
          cell.classList.toggle("is-focus", cell.dataset.date === booking.selectedDate);
        });
        renderSelectedDays();
        if (!booking.selectedDates.length && bookingTimes) bookingTimes.hidden = true;
        else renderTimeFrame();
      });

      const warning = document.createElement("small");
      warning.className = "selected-day-warning";
      warning.setAttribute("role", "status");
      const rememberTime = (field, input) => {
        input.addEventListener("input", () => {
          booking.dayOverrides.set(date, { ...booking.dayOverrides.get(date), [field]: input.value });
          updateDayWarning(row, date);
        });
      };
      rememberTime("start", start);
      rememberTime("end", end);
      times.append(start, dash, end, remove);
      row.append(label, times, warning);
      updateDayWarning(row, date);
    } else {
      // One day: the frame above is the frame, so the row is a summary only.
      row.append(label);
    }

    dayPickerList.appendChild(row);
  }
}

/**
 * Every day with the frame that applies to it.
 *
 * The two fields above are the frame for the booking. A day whose own row was
 * edited keeps its own times; the rest follow the fields, so changing the
 * common frame changes every day that was not singled out.
 */
function selectedDayFrames() {
  const base = chosenFrame(false);
  return booking.selectedDates.map((date) => {
    const row = dayPickerList && dayPickerList.querySelector(`.selected-day[data-date="${date}"]`);
    const startField = row && row.querySelector('[data-field="start"]');
    const endField = row && row.querySelector('[data-field="end"]');
    if (!startField || !endField) {
      return { date, start: base.start, end: base.end, label: base.label };
    }
    const start = minutesOf(startField.value);
    const end = minutesOf(endField.value);
    return {
      date,
      start,
      end,
      label: start === null || end === null ? "" : `${clockLabel12(start)} – ${clockLabel12(end)}`
    };
  });
}

function renderTimeFrame() {
  if (!bookingTimes) return;
  const day = booking.days.find((entry) => entry.date === booking.selectedDate);
  if (!day) return;

  bookingTimes.hidden = false;
  if (bookingDay) bookingDay.textContent = dayLabel(day.date);

  // The frames already held that day, so the visitor can see what is left
  // before typing rather than discovering the clash on submit.
  if (busyList && busyHeading) {
    busyList.innerHTML = "";
    const bus = day.bus || [];
    busyHeading.hidden = bus.length === 0;
    busyList.hidden = bus.length === 0;
    for (const entry of bus) {
      const item = document.createElement("li");
      item.textContent = entry.label;
      busyList.appendChild(item);
    }
  }

  if (bookingNote) bookingNote.textContent = MEETING_TYPE_COPY[booking.type].note;
  refreshTimeFrameNote();
  bookingTimes.scrollIntoView({ block: "nearest", behavior: prefersReducedMotion() ? "auto" : "smooth" });
}

/** Show the length of the chosen frame, or what is wrong with it, as it is typed. */
function refreshTimeFrameNote() {
  if (!timeFrameNote) return;
  if (!booking.selectedDate) {
    timeFrameNote.textContent = "";
    timeFrameNote.className = "time-frame-note";
    return;
  }

  const frame = chosenFrame(booking.selectedDates.length === 1);
  if (frame.error) {
    timeFrameNote.textContent = frame.error;
    timeFrameNote.className = "time-frame-note is-error";
    return;
  }

  const length = frame.end - frame.start;
  const hours = Math.floor(length / 60);
  const minutes = length % 60;
  const lengthText = [hours ? `${hours} hour${hours === 1 ? "" : "s"}` : "", minutes ? `${minutes} minutes` : ""]
    .filter(Boolean)
    .join(" ");
  timeFrameNote.textContent = `${frame.label} · ${lengthText}`;
  timeFrameNote.className = "time-frame-note is-ok";
}

for (const input of [meetingStartInput, meetingEndInput]) {
  const refresh = () => {
    refreshTimeFrameNote();
    if (booking.selectedDates.length > 1) renderSelectedDays();
  };
  input?.addEventListener("input", refresh);
  input?.addEventListener("change", refresh);
}

document.querySelector("#clear-days")?.addEventListener("click", () => {
  booking.selectedDates = [];
  booking.selectedDate = "";
  booking.selectedTime = "";
  booking.dayOverrides.clear();
  if (meetingDateInput) meetingDateInput.value = "";
  calendarGrid?.querySelectorAll(".calendar-day").forEach((cell) => {
    cell.classList.remove("is-selected", "is-focus");
  });
  renderSelectedDays();
  if (bookingTimes) bookingTimes.hidden = true;
});

document.querySelector("[data-clear-date]")?.addEventListener("click", () => {
  booking.selectedDates = [];
  booking.selectedDate = "";
  booking.selectedTime = "";
  booking.dayOverrides.clear();
  renderSelectedDays();
  if (meetingDateInput) meetingDateInput.value = "";
  if (bookingTimes) bookingTimes.hidden = true;
  calendarGrid?.querySelectorAll(".calendar-day").forEach((cell) => cell.classList.remove("is-selected", "is-focus"));
});

function applyMeetingType(type) {
  const copy = MEETING_TYPE_COPY[type] || MEETING_TYPE_COPY.facility;
  booking.type = type;
  // A different section has different rooms (or none), so the previous choice
  // cannot carry over. Picking a room is part of choosing the section now.
  booking.venue = "";
  booking.venues = [];
  if (meetingTypeLabel) meetingTypeLabel.textContent = copy.label;
  if (bookingTitle) bookingTitle.textContent = copy.title;
  if (bookingHours) bookingHours.textContent = copy.hours;
  if (bookingNote) bookingNote.textContent = copy.note;

  booking.selectedDates = [];
  booking.selectedDate = "";
  booking.selectedTime = "";
  booking.dayOverrides.clear();
  renderSelectedDays();
  if (meetingDateInput) meetingDateInput.value = "";
  if (bookingTimes) bookingTimes.hidden = true;
  loadAvailability(type);
}

function resetMeetingFlow() {
  if (!meetingForm) return;
  meetingForm.hidden = true;
  booking.availabilityRequestId += 1;
  booking.loading = false;
  calendarLoading(false);
  meetingForm.reset();
  meetingTypeInput.value = "facility";
  locationField.hidden = true;
  locationInput.required = false;
  booking.selectedDates = [];
  booking.selectedDate = "";
  booking.selectedTime = "";
  booking.dayOverrides.clear();
  renderSelectedDays();
  booking.venue = "";
  booking.venues = [];
  if (venueSelect) venueSelect.value = "";
  if (venuePicker) venuePicker.hidden = true;
  if (bookingTimes) bookingTimes.hidden = true;
  if (meetingDateInput) meetingDateInput.value = "";
  if (timeFrameNote) {
    timeFrameNote.textContent = "";
    timeFrameNote.className = "time-frame-note";
  }
  meetingForm.querySelectorAll("[aria-invalid]").forEach((field) => field.removeAttribute("aria-invalid"));
  document.querySelectorAll(".meeting-choice").forEach((choice) => choice.classList.remove("selected"));
  setStatus(meetingStatus, "");
}

document.querySelectorAll("[data-meeting-type]").forEach((button) => {
  button.addEventListener("click", () => {
    const type = button.dataset.meetingType;
    resetMeetingFlow();
    meetingTypeInput.value = type;
    locationField.hidden = type !== "outside";
    locationInput.required = type === "outside";
    document.querySelectorAll(".meeting-choice").forEach((choice) => {
      choice.classList.toggle("selected", choice === button);
    });
    meetingForm.hidden = false;
    animateIn(meetingForm);
    applyMeetingType(type);
    setStatus(meetingStatus, "");
    meetingForm.scrollIntoView({ block: "nearest", behavior: prefersReducedMotion() ? "auto" : "smooth" });
  });
});

const resetMeetingButton = document.querySelector("[data-reset-meeting]");
if (resetMeetingButton) resetMeetingButton.addEventListener("click", resetMeetingFlow);

if (meetingForm) {
  meetingForm.addEventListener("submit", async (event) => {
    event.preventDefault();

    if (MEETING_TYPE_COPY[booking.type] && MEETING_TYPE_COPY[booking.type].hasVenues && !booking.venue) {
      setStatus(meetingStatus, "Select a venue before continuing.", "error");
      venueSelect?.focus();
      return;
    }
    if (!booking.selectedDates.length) {
      setStatus(meetingStatus, "Choose a day from the calendar first — tap as many as the programme needs.", "error");
      document.querySelector("#booking-calendar")?.scrollIntoView({
        block: "center",
        behavior: prefersReducedMotion() ? "auto" : "smooth"
      });
      return;
    }

    // The frame is typed, so it is checked here as well as on the server.
    const frame = chosenFrame(booking.selectedDates.length === 1);
    if (frame.error) {
      setStatus(meetingStatus, frame.error, "error");
      (meetingStartInput || meetingEndInput)?.focus();
      return;
    }

    // Each day carries its own frame. One bad row stops the send, with the day
    // named, rather than dropping that day from the booking silently.
    const frames = selectedDayFrames();
    for (const entry of frames) {
      const issue = dayFrameIssue(entry.date, entry.start, entry.end);
      if (issue) {
        setStatus(meetingStatus, `${dayLabel(entry.date)}: ${issue}`, "error");
        dayPickerList?.querySelector(`.selected-day[data-date="${entry.date}"] [data-field="start"]`)?.focus();
        return;
      }
    }
    if (!meetingForm.reportValidity()) return;

    const submitButton = meetingForm.querySelector('button[type="submit"]');
    const originalLabel = submitButton.innerHTML;
    const body = Object.fromEntries(new FormData(meetingForm).entries());
    body.time = (meetingStartInput && meetingStartInput.value) || "";
    body.endTime = (meetingEndInput && meetingEndInput.value) || "";
    // The first day stays in `date`/`time`/`endTime` so a single-day booking is
    // exactly what it always was; every day, including the first, is in `days`.
    body.date = frames[0].date;
    body.time = clockLabel24(frames[0].start);
    body.endTime = clockLabel24(frames[0].end);
    body.days = frames.map((entry) => ({
      date: entry.date,
      time: clockLabel24(entry.start),
      endTime: clockLabel24(entry.end)
    }));
    if (MEETING_TYPE_COPY[booking.type] && MEETING_TYPE_COPY[booking.type].hasVenues) {
      body.venue = booking.venue;
    }
    booking.selectedTime = frame.label;

    submitButton.disabled = true;
    setButtonBusy(submitButton, true, "Sending…");
    setStatus(meetingStatus, "Sending your request…");

    try {
      const result = await postJson("/api/meetings", body);
      meetingForm.reset();
      meetingTypeInput.value = body.meetingType;
      locationField.hidden = body.meetingType !== "outside";
      locationInput.required = body.meetingType === "outside";
      document.querySelectorAll(".meeting-choice").forEach((choice) => {
        choice.classList.toggle("selected", choice.dataset.meetingType === body.meetingType);
      });
      booking.selectedDates = [];
      booking.selectedDate = "";
      booking.selectedTime = "";
      booking.dayOverrides.clear();
      renderSelectedDays();
      if (bookingTimes) bookingTimes.hidden = true;
      applyMeetingType(body.meetingType);
      if (venueSelect) venueSelect.value = "";

      setStatus(meetingStatus, `Request ${result.meeting.id} received.`, "success");
      showMeetingToast("Request received.");
    } catch (error) {
      setStatus(meetingStatus, error.message, "error");
      if (/already booked|not free|just taken/i.test(error.message)) loadAvailability(booking.type);
    } finally {
      submitButton.disabled = false;
      setButtonBusy(submitButton, false);
      submitButton.innerHTML = originalLabel;
    }
  });
}

/* -------------------------------------------------------------------------- */
/* 6. Training registration                                                    */
/* -------------------------------------------------------------------------- */

const trainingRegistration = document.querySelector("#training-registration");
const trainingForm = document.querySelector("#training-form");
const registerTrainingButton = document.querySelector("[data-show-training-form]");
if (registerTrainingButton) {
  registerTrainingButton.addEventListener("click", () => {
    trainingRegistration.hidden = false;
    animateIn(trainingRegistration);
    trainingRegistration.scrollIntoView({ block: "start", behavior: prefersReducedMotion() ? "auto" : "smooth" });
    trainingForm.querySelector("input[name='name']").focus({ preventScroll: true });
  });
}

/* -------------------------------------------------------------------------- */
/* 7. Shared service-request forms                                             */
/* -------------------------------------------------------------------------- */

/*
 * Every unit form posts to its own desk.
 *
 * `data-desk` on the form names the unit whose dashboard receives it. A form
 * without it goes to the general submission route, which still works, but a
 * form with it lands on exactly one unit's queue — which is the whole point.
 *
 * No unit form asks the visitor to type an email address for us to reply to
 * unless that address is genuinely part of the request. Where a reply is needed,
 * the officer writes to the address on the request.
 */
document.querySelectorAll("[data-service-form]").forEach((form) => {
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!form.reportValidity()) return;

    const serviceType = form.dataset.serviceForm;
    const desk = form.dataset.desk || "";
    const status = form.querySelector(".form-status");
    const submitButton = form.querySelector('button[type="submit"]');
    const originalLabel = submitButton.innerHTML;
    const body = Object.fromEntries(new FormData(form).entries());
    body.serviceType = serviceType;

    submitButton.disabled = true;
    setButtonBusy(submitButton, true, "Sending…");
    setStatus(status, "Sending your request securely…");

    try {
      const result = desk
        ? await postJson(`/api/desk-requests/${desk}`, body)
        : await postJson("/api/service-requests", body);

      form.reset();
      const reference = (result && result.reference) || (result && result.request && result.request.id) || "";
      setStatus(status, reference ? `Request received · Reference: ${reference}` : "Request received.", "success");
      form.scrollIntoView({ block: "nearest", behavior: prefersReducedMotion() ? "auto" : "smooth" });
    } catch (error) {
      setStatus(status, error.message, "error");
    } finally {
      submitButton.disabled = false;
      setButtonBusy(submitButton, false);
      submitButton.innerHTML = originalLabel;
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 7b. Website (student email) and Webometrics forms                           */
/* -------------------------------------------------------------------------- */

const UNIT_FORM_META = {
  website: {
    endpoint: "/api/unit-requests/website",
    form: "#student-email-form",
    status: "#student-email-status",
    idle: "",
    done: (id) => `Reference: ${id}`
  },
  webometrics: {
    endpoint: "/api/unit-requests/webometrics",
    form: "#webometrics-form",
    status: "#webometrics-status",
    idle: "",
    done: (id) => `Reference: ${id}`
  }
};

for (const [kind, meta] of Object.entries(UNIT_FORM_META)) {
  const form = document.querySelector(meta.form);
  if (!form) continue;

  const status = document.querySelector(meta.status);

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!form.reportValidity()) return;

    const submitButton = form.querySelector('button[type="submit"]');
    const originalLabel = submitButton.innerHTML;
    const body = Object.fromEntries(new FormData(form).entries());

    submitButton.disabled = true;
    setButtonBusy(submitButton, true, "Sending…");
    setStatus(status, "Sending your request…");

    try {
      const result = await postJson(meta.endpoint, body);
      form.reset();
      const reference = (result.request && result.request.id) || result.reference || "";
      setStatus(status, reference ? `Request received · Reference: ${reference}` : "Request received.", "success");
      form.scrollIntoView({ block: "nearest", behavior: prefersReducedMotion() ? "auto" : "smooth" });
    } catch (error) {
      setStatus(status, error.message, "error");
    } finally {
      submitButton.disabled = false;
      setButtonBusy(submitButton, false);
      submitButton.innerHTML = originalLabel;
    }
  });

  // A recovery request needs the profile link, so ask for it in the browser too.
  if (kind === "webometrics") {
    const topic = form.querySelector("select[name='topic']");
    const link = form.querySelector("input[name='scholarUrl']");
    if (topic && link) {
      const sync = () => {
        const needsLink = ["scholar-recover", "scholar-update", "publication"].includes(topic.value);
        link.required = needsLink;
        const hint = link.parentElement.querySelector(".field-hint");
        if (hint) {
          hint.textContent = needsLink
            ? "Paste the link so the team can find your profile — required for this request."
            : "Optional. Paste your profile link if you have one.";
        }
      };
      topic.addEventListener("change", sync);
      sync();
    }
  }
}

/* -------------------------------------------------------------------------- */
/* 8. Contact panel and page utilities                                         */
/* -------------------------------------------------------------------------- */

const contactTrigger = document.querySelector("[data-show-contact]");
if (contactTrigger) {
  contactTrigger.addEventListener("click", () => {
    const form = document.querySelector("#contact-form");
    const isOpening = form.hidden;
    form.hidden = !isOpening;
    contactTrigger.setAttribute("aria-expanded", String(isOpening));
    if (isOpening) {
      animateIn(form);
      form.scrollIntoView({ block: "nearest", behavior: prefersReducedMotion() ? "auto" : "smooth" });
      form.querySelector("input[name='name']").focus({ preventScroll: true });
    }
  });
}

document.querySelectorAll("[data-back-to-top]").forEach((button) => {
  button.addEventListener("click", () => {
    window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? "auto" : "smooth" });
  });
});

/* -------------------------------------------------------------------------- */
/* 9. Portal service desk (student)                                           */
/* -------------------------------------------------------------------------- */

const portal = {
  step: 1,
  student: null,
  issues: [],
  issue: null,
  ticket: null,
  faceVerified: false,
  historyRun: 0,
  lookupRun: 0
};

const portalSteps = document.querySelector("#portal-steps");
const portalStepIndicators = [...document.querySelectorAll("[data-step-indicator]")];
const portalViews = {
  1: document.querySelector("#portal-step-identify"),
  2: document.querySelector("#portal-step-issue"),
  3: document.querySelector("#portal-step-describe"),

  done: document.querySelector("#portal-step-done")
};

/**
 * Text from the server, made safe to drop into an HTML template.
 *
 * The portal builds its cards with template strings, so anything the roster or
 * a request carries has to be escaped before it is interpolated. Kept here with
 * the other small formatters rather than next to whichever screen happened to
 * need it first.
 */
function escapeHtml(value) {
  return String(value === null || value === undefined ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function initials(name) {
  return String(name || "")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0].toUpperCase())
    .join("");
}

function portalGoTo(step, { scroll = true } = {}) {
  portal.step = step;
  Object.entries(portalViews).forEach(([key, view]) => {
    if (!view) return;
    const wasHidden = view.hidden;
    view.hidden = String(key) !== String(step);
    if (String(key) === String(step) && wasHidden) animateIn(view);
  });

  const numeric = Number(step);
  portalStepIndicators.forEach((indicator) => {
    const index = Number(indicator.dataset.stepIndicator);
    const complete = step === "done" ? true : index < numeric;
    indicator.classList.toggle("is-complete", complete);
    indicator.classList.toggle("is-current", index === numeric);
    if (index === numeric) indicator.setAttribute("aria-current", "step");
    else indicator.removeAttribute("aria-current");
    indicator.hidden = false;
  });

  const target = portalViews[step];
  if (!target || !scroll) return;
  const heading = target.querySelector("h2");
  if (heading) {
    heading.setAttribute("tabindex", "-1");
    heading.focus({ preventScroll: true });
  }
  target.scrollIntoView({ block: "start", behavior: prefersReducedMotion() ? "auto" : "smooth" });
}

function portalReset() {
  stopPortalCamera();
  portal.lookupRun += 1;
  setPortalLookupLoading(false);
  portal.faceVerified = false;
  portal.student = null;
  portal.issue = null;
  portal.ticket = null;

  const identifyForm = document.querySelector("#portal-identify-form");
  if (identifyForm) {
    identifyForm.reset();
    const button = identifyForm.querySelector('button[type="submit"]');
    if (button) { button.disabled = false; setButtonBusy(button, false); }
    setStatus(identifyForm.querySelector(".form-status"), "");
  }
  const descriptionForm = document.querySelector("#portal-describe-form");
  if (descriptionForm) {
    descriptionForm.reset();
    setStatus(descriptionForm.querySelector(".form-status"), "");
  }
  document.querySelector("#portal-issue-picker").hidden = true;
  document.querySelector("#portal-identity").hidden = false;
  document.querySelector("#issue-list").innerHTML = "";
  document.querySelector("#issue-selected").hidden = true;
  setStatus(document.querySelector("#portal-issue-status"), "");
  document.querySelector("#portal-issue-continue").disabled = true;

  portalGoTo(1);
}

/* --- Step 1: identify ----------------------------------------------------- */

function setPortalLookupLoading(loading) {
  const skeleton = document.querySelector("#portal-identity-skeleton");
  const identity = document.querySelector("#portal-identity");
  const picker = document.querySelector("#portal-issue-picker");
  const status = document.querySelector("#portal-lookup-status");
  const wasLoading = skeleton && !skeleton.hidden;
  if (skeleton) skeleton.hidden = !loading;
  if (identity) { identity.hidden = loading; if (!loading && wasLoading) animateIn(identity); }
  if (picker && loading) picker.hidden = true;
  if (status) status.textContent = loading ? "Loading your student record…" : "";
}

const identifyForm = document.querySelector("#portal-identify-form");
if (identifyForm) {
  identifyForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!identifyForm.reportValidity()) return;

    const status = identifyForm.querySelector(".form-status");
    const button = identifyForm.querySelector('button[type="submit"]');
    const body = Object.fromEntries(new FormData(identifyForm).entries());
    const originalLabel = button.innerHTML;

    const run = ++portal.lookupRun;
    button.disabled = true;
    setButtonBusy(button, true, "Checking…");
    setStatus(status, "");
    setPortalLookupLoading(true);
    portalGoTo(2, { scroll: false });

    try {
      const result = await postJson("/api/portal/lookup", body);
      if (run !== portal.lookupRun) return;
      setPortalLookupLoading(false);
      portal.student = result.student;
      portal.issues = Array.isArray(result.issues) ? result.issues : [];
      portal.faceVerified = result.faceVerified === true;

      renderIdentity({ preserveFace: true });
      renderIssues();
      setStatus(status, "");
      portalGoTo(2);
    } catch (error) {
      if (run !== portal.lookupRun) return;
      setPortalLookupLoading(false);
      portalGoTo(1, { scroll: false });
      if (error.message === SERVER_UNREACHABLE) {
        setStatusWithRetry(status, error.message, () => identifyForm.requestSubmit());
      } else {
        setStatus(status, error.message, "error");
        if (/does not correspond/i.test(error.message)) {
          identifyForm.querySelector('input[name="name"]').focus();
        }
      }
      if (!/does not correspond/i.test(error.message)) { button.disabled = false; button.focus({ preventScroll: true }); }
    } finally {
      if (run === portal.lookupRun) {
        button.disabled = false;
        setButtonBusy(button, false);
        button.innerHTML = originalLabel;
      }
    }
  });
}

/* --- Sign-in with a UNN Google account ------------------------------------ */

/*
 * A browser will never tell a page the visitor's email — so the page cannot
 * "detect" it. What it can do is ask Google, and Google answers. That is this:
 * one tap, and the address arrives already proven by the university's own
 * Workspace domain.
 *
 * Nothing here runs unless the server has GOOGLE_CLIENT_ID set. Without it the
 * sign-in panel stays hidden and the registration-number form is the only way
 * in, exactly as it was.
 */
const SIGNIN_REASONS = {
  cancelled: "Sign-in was cancelled. You can try again, or enter your details below.",
  domain: "That Google account is not a @unn.edu.ng address. Use the account the university gave you.",
  notonroster: "Your @unn.edu.ng address is not on a verified record yet. Request student registration before submitting a complaint.",
  unverified: "Google has not verified that address. Try a different account.",
  unavailable: "Sign-in is not set up on this site yet. Enter your registration number below."
};

async function initPortalSignIn() {
  const panel = document.querySelector("#portal-signin");
  const divider = document.querySelector("#portal-signin-divider");
  const message = document.querySelector("#portal-signin-message");
  if (!panel) return;

  const params = new URLSearchParams(location.search);
  const reason = params.get("signin");

  let session = null;
  try {
    session = await apiFetch("/api/portal/session", { headers: { Accept: "application/json" } }).then(
      (response) => readJsonResponse(response)
    );
  } catch {
    session = null;
  }

  if (!session || !session.configured) {
    // No Google credentials on the server: the form below is the whole way in.
    panel.hidden = true;
    if (divider) divider.hidden = true;
    return;
  }

  panel.hidden = false;
  if (divider) divider.hidden = false;

  if (message && reason && SIGNIN_REASONS[reason]) {
    message.textContent = SIGNIN_REASONS[reason];
    message.classList.add("is-error");
  }

  // Signed in and on the register: skip the form entirely. They are known.
  if (session.signedIn && session.student) {
    panel.hidden = true;
    if (divider) divider.hidden = true;
    const form = document.querySelector("#portal-identify-form");
    if (form) form.hidden = true;
    portal.student = session.student;
    portal.email = session.email;
    portal.faceVerified = session.faceVerified === true;
    try {
      const response = await apiFetch("/api/portal/issues", { headers: { Accept: "application/json" } });
      const data = await readJsonResponse(response);
      portal.issues = data && Array.isArray(data.issues) ? data.issues : [];
    } catch { portal.issues = []; }
    renderIdentity({ preserveFace: true });
    renderIssues();
    portalGoTo(2, { scroll: false });
  }

  // A clean URL after the redirect, so a refresh does not replay the reason.
  if (reason && history.replaceState) {
    params.delete("signin");
    const query = params.toString();
    history.replaceState({}, "", `${location.pathname}${query ? `?${query}` : ""}`);
  }
}

function renderIdentity({ preserveFace = false } = {}) {
  const student = portal.student;
  if (!student) return;
  stopPortalCamera();
  if (!preserveFace) portal.faceVerified = false;
  const syntheticRecord = student.synthetic === true;
  const identity = document.querySelector("#portal-identity");
  if (identity) identity.classList.toggle("is-synthetic", syntheticRecord);
  const sampleRecordNote = document.querySelector("#portal-sample-record-note");
  if (sampleRecordNote) sampleRecordNote.hidden = !syntheticRecord;
  const facePanel = document.querySelector("#portal-face-panel");
  const registrationPanel = document.querySelector("#portal-register-form");
  const needsRegistration = !/^[^\s@]+@unn\.edu\.ng$/i.test(String(student.email || "").trim());
  if (registrationPanel) registrationPanel.hidden = syntheticRecord || !needsRegistration;
  if (facePanel) facePanel.hidden = syntheticRecord || needsRegistration;
  const faceStatus = document.querySelector("#portal-face-status");
  const faceButton = document.querySelector("#portal-face-button");
  const noEnrolledPhoto = !syntheticRecord && !needsRegistration && student.photoEnrolled === false;
  if (faceButton) faceButton.disabled = noEnrolledPhoto;
  if (portal.faceVerified) setStatus(faceStatus, "Face verified.", "success");
  else if (noEnrolledPhoto) {
    setStatus(faceStatus, "There is no enrolled face photo on this record yet.", "error");
  } else if (!syntheticRecord && !needsRegistration && cameraBlockedByPolicy()) {
    setStatus(faceStatus, "Open this page in a full browser tab to use your camera.", "error");
  } else setStatus(faceStatus, "");
  const continueButton = document.querySelector("#portal-confirm-identity");
  if (continueButton) continueButton.disabled = !portal.faceVerified;
  const avatar = document.querySelector("#portal-avatar");
  avatar.textContent = "";
  if (student.photo && student.photo.startsWith("/assets/")) {
    const image = document.createElement("img");
    image.src = student.photo;
    image.alt = "Synthetic placeholder avatar — not a verified face photo";
    image.width = 64;
    image.height = 64;
    avatar.append(image);
  } else {
    avatar.textContent = initials(student.fullName);
  }
  document.querySelector("#portal-student-name").textContent = student.fullName;
  document.querySelector("#portal-student-reg").textContent = student.registrationNumber;
  document.querySelector("#portal-student-department").textContent = student.department || "—";
  document.querySelector("#portal-student-faculty").textContent = student.faculty || "—";
  document.querySelector("#portal-student-level").textContent = student.level || "—";
  document.querySelector("#portal-student-gender").textContent = student.gender || "—";
  document.querySelector("#portal-student-phone").textContent = student.phone || "—";
  // A field the record does not hold is not shown as a blank row. The roster is
  // built from a form that never asked for an email, so an empty "Email —" line
  // reads as something broken rather than something absent.
  const emailCell = document.querySelector("#portal-student-email");
  const emailRow = emailCell ? emailCell.closest("div") : null;
  if (emailCell && emailRow) {
    const hasEmail = Boolean(student.email && String(student.email).trim());
    emailRow.hidden = !hasEmail;
    emailCell.textContent = hasEmail ? student.email : "";
  }
  document.querySelector("#portal-identity").hidden = false;
  document.querySelector("#portal-issue-picker").hidden = true;
}

/* --- Step 2: confirm and choose an issue ---------------------------------- */

const confirmIdentityButton = document.querySelector("#portal-confirm-identity");
if (confirmIdentityButton) {
  confirmIdentityButton.addEventListener("click", () => {
    if (!portal.faceVerified) return;
    document.querySelector("#portal-identity").hidden = true;
    document.querySelector("#portal-issue-picker").hidden = false;
    document.querySelector("#issue-list").querySelector("input")?.focus();
  });
}

// The server issues a random direction order and checks YuNet landmarks plus
// the private enrolled photo. Inline feedback only guides captures: the client
// cannot issue a face proof. No upload control or stored image is accepted.
const portalCamera = { stream: null, challenge: null, index: 0, run: 0 };
const liveness = document.querySelector("#portal-liveness");
const cameraVideo = document.querySelector("#portal-liveness-video");
const cameraStatus = document.querySelector("#portal-liveness-status");
function setCameraStatus(message) {
  if (cameraStatus && cameraStatus.textContent !== message) setStatus(cameraStatus, message);
}
const promptFor = {
  center: "Keep your face straight toward the camera"
};
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function stopPortalCamera() {
  portalCamera.run += 1;
  if (portalCamera.stream) portalCamera.stream.getTracks().forEach((track) => track.stop());
  portalCamera.stream = null;
  portalCamera.challenge = null;
  portalCamera.index = 0;
  if (cameraVideo) cameraVideo.srcObject = null;
  if (liveness) liveness.hidden = true;
}
function showCameraStep() {
  const challenge = portalCamera.challenge;
  if (!challenge) return;
  document.querySelector("#portal-liveness-progress").textContent = `Front view ${portalCamera.index + 1} of 3`;
  document.querySelector("#portal-liveness-instruction").textContent = promptFor[challenge.steps[portalCamera.index]];
  setCameraStatus(portalCamera.index === 0 ? "Align your face with the outline." : "");
}
function liveCameraFrame() {
  if (!cameraVideo || cameraVideo.readyState < 2 || !cameraVideo.videoWidth) throw new Error("Camera is not ready yet. Try again.");
  const canvas = document.createElement("canvas");
  const scale = Math.min(1, 640 / cameraVideo.videoWidth);
  canvas.width = Math.round(cameraVideo.videoWidth * scale);
  canvas.height = Math.round(cameraVideo.videoHeight * scale);
  canvas.getContext("2d").drawImage(cameraVideo, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", 0.72);
}
function cameraBlockedByPolicy() {
  try {
    const policy = document.permissionsPolicy || document.featurePolicy;
    return Boolean(policy && policy.allowsFeature("camera") === false);
  } catch { return false; }
}
function cameraErrorMessage(error) {
  if (error.name === "NotAllowedError" || error.name === "PermissionDeniedError") {
    return window.self !== window.top
      ? "Open this page in a full browser tab to use your camera."
      : "Camera permission denied. Allow it in your browser settings and retry.";
  }
  if (error.name === "NotFoundError" || error.name === "DevicesNotFoundError")
    return "No camera found. Connect or enable one, then retry.";
  if (error.name === "NotReadableError" || error.name === "TrackStartError")
    return "Camera is in use. Close other camera apps and retry.";
  return error.message || "Camera unavailable. Try again.";
}
function poseMatches(step, yaw) {
  return step === "center" && Math.abs(yaw) < 0.14;
}
async function scanCameraChallenge(run) {
  const challenge = portalCamera.challenge;
  const deadline = Date.now() + 35_000;
  for (let index = 0; index < challenge.steps.length; index += 1) {
    portalCamera.index = index;
    showCameraStep();
    const step = challenge.steps[index];
    let stable = 0;
    while (portalCamera.run === run && Date.now() < deadline) {
      await pause(560);
      if (portalCamera.run !== run) return;
      const frame = liveCameraFrame();
      const pose = await postJson("/api/portal/face/pose", { challengeId: challenge.challengeId, frame });
      if (portalCamera.run !== run) return;
      if (!pose.found) {
        stable = 0;
        setCameraStatus(pose.message || "Place one face inside the outline.");
        continue;
      }
      stable = poseMatches(step, pose.yaw) ? stable + 1 : 0;
      if (!stable) {
        setCameraStatus("Face the camera.");
        continue;
      }
      setCameraStatus("Hold still…");
      if (stable < 2) continue;
      if (Date.now() >= deadline) break;
      let result;
      try {
        result = await postJson("/api/portal/face/frame", {
          challengeId: challenge.challengeId, index, frame: liveCameraFrame()
        });
      } catch (error) {
        if (/hold each position/i.test(error.message)) { stable = 0; continue; }
        throw error;
      }
      if (portalCamera.run !== run) return;
      if (result.verified) {
        portal.faceVerified = true;
        stopPortalCamera();
        document.querySelector("#portal-confirm-identity").disabled = false;
        setStatus(document.querySelector("#portal-face-status"), "Face verified.", "success");
        return;
      }
      break;
    }
    if (portalCamera.run !== run) return;
    if (Date.now() >= deadline) throw new Error("Check timed out. Keep your face in the outline and retry.");
  }
  throw new Error("Check incomplete. Try again.");
}

document.querySelector("#portal-face-button")?.addEventListener("click", async (event) => {
  if (!portal.student) return;
  const button = event.currentTarget;
  const status = document.querySelector("#portal-face-status");
  if (portal.student.photoEnrolled === false) {
    setStatus(status, "There is no enrolled face photo on this record yet.", "error");
    return;
  }
  if (cameraBlockedByPolicy()) {
    setStatus(status, "Open this page in a full browser tab to use your camera.", "error");
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    setStatus(status, "Open this page in a full browser tab to use your camera.", "error");
    return;
  }
  stopPortalCamera();
  portal.faceVerified = false;
  document.querySelector("#portal-confirm-identity").disabled = true;
  button.disabled = true;
  liveness.hidden = false;
  setStatus(status, "");
  setCameraStatus("Requesting camera access…");
  const run = portalCamera.run;
  // No await, challenge request, or other async step before this call: browsers
  // can show the permission prompt directly from the user's click gesture.
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user" } });
    if (portalCamera.run !== run) { stream.getTracks().forEach((track) => track.stop()); return; }
    portalCamera.stream = stream;
    cameraVideo.srcObject = stream;
    await cameraVideo.play();
    if (portalCamera.run !== run) return;
    portalCamera.challenge = await postJson("/api/portal/face/challenge", {
      registrationNumber: portal.student.registrationNumber, name: portal.student.fullName
    });
    if (portalCamera.run !== run) return;
    await scanCameraChallenge(run);
  } catch (error) {
    if (portalCamera.run !== run) return;
    stopPortalCamera();
    portal.faceVerified = false;
    setStatus(status, cameraErrorMessage(error), "error");
  } finally { button.disabled = false; }
});
document.querySelector("#portal-liveness-cancel")?.addEventListener("click", () => {
  stopPortalCamera();
  setStatus(document.querySelector("#portal-face-status"), "Check cancelled.");
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden && portalCamera.stream) {
    stopPortalCamera();
    setStatus(document.querySelector("#portal-face-status"), "Camera stopped. Retry when ready.");
  }
});

const restartButton = document.querySelector("#portal-restart");
if (restartButton) restartButton.addEventListener("click", portalReset);

const issueBackButton = document.querySelector("#portal-issue-back");
if (issueBackButton) {
  issueBackButton.addEventListener("click", () => {
    document.querySelector("#portal-issue-picker").hidden = true;
    document.querySelector("#portal-identity").hidden = false;
    document.querySelector("#portal-issue-continue").disabled = true;
    portal.issue = null;
  });
}

function renderIssues() {
  const list = document.querySelector("#issue-list");
  list.innerHTML = "";

  for (const issue of portal.issues) {
    const id = `issue-${issue.id}`;
    const option = document.createElement("label");
    option.className = "issue-option";
    option.setAttribute("for", id);
    option.innerHTML = `
      <input type="radio" id="${id}" name="portal-issue" value="${issue.id}">
      <span class="issue-body">
        <span class="issue-title">${escapeHtml(issue.label)}</span>
        <span class="issue-summary">${escapeHtml(issue.summary)}</span>
      </span>
      <span class="issue-check" aria-hidden="true"></span>
    `;
    list.appendChild(option);
  }

}

// One listener for the whole list; the options are re-rendered inside it.
document.querySelector("#issue-list")?.addEventListener("change", (event) => {
  const chosen = event.target.closest('input[name="portal-issue"]');
  if (!chosen) return;

  portal.issue = portal.issues.find((issue) => issue.id === chosen.value) || null;
  document.querySelectorAll(".issue-option").forEach((option) => {
    option.classList.toggle("is-selected", option.contains(chosen));
  });

  const summary = document.querySelector("#issue-selected");
  setStatus(document.querySelector("#portal-issue-status"), "");
  if (portal.issue) {
    summary.hidden = false;
    summary.innerHTML = `
      <span>Selected: <strong>${escapeHtml(portal.issue.label)}</strong></span>
    `;
  } else {
    summary.hidden = true;
  }
  document.querySelector("#portal-issue-continue").disabled = !portal.issue;
});

const issueContinueButton = document.querySelector("#portal-issue-continue");
if (issueContinueButton) {
  issueContinueButton.addEventListener("click", () => {
    if (!portal.issue) return;
    renderDescribeSummary();
    portalGoTo(3);
  });
}

/* --- Step 3: describe and submit ----------------------------------------- */

function renderDescribeSummary() {
  const container = document.querySelector("#describe-summary");
  container.innerHTML = `
    <div><span>Student</span><strong>${escapeHtml(portal.student.fullName)} · ${escapeHtml(portal.student.registrationNumber)}</strong></div>
    <div><span>Issue</span><strong>${escapeHtml(portal.issue.label)}</strong></div>
  `;

}

const describeForm = document.querySelector("#portal-describe-form");
if (describeForm) {
  describeForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!describeForm.reportValidity()) return;

    const status = describeForm.querySelector(".form-status");
    const button = describeForm.querySelector('button[type="submit"]');
    const originalLabel = button.innerHTML;
    const description = describeForm.querySelector('textarea[name="description"]').value.trim();

    button.disabled = true;
    button.textContent = "Sending to the Portal Unit…";
    setStatus(status, "");

    try {
      const result = await postJson("/api/portal/tickets", {
        registrationNumber: portal.student.registrationNumber,
        name: portal.student.fullName,
        issueId: portal.issue.id,
        description
      });

      portal.ticket = result.ticket;
      renderDone(result.ticket);
      portalGoTo("done");
    } catch (error) {
      if (/face check/i.test(error.message)) {
        portal.faceVerified = false;
        document.querySelector("#portal-confirm-identity").disabled = true;
      }
      setStatus(status, error.message, "error");
    } finally {
      button.disabled = false;
      button.innerHTML = originalLabel;
    }
  });
}

function renderDone(ticket) {
  document.querySelector("#done-grid").innerHTML = `
    <div><dt>Ticket number</dt><dd class="emphasis">${escapeHtml(ticket.id)}</dd></div>
    <div><dt>Issue</dt><dd>${escapeHtml(ticket.issueLabel)}</dd></div>
    <div><dt>Submitted</dt><dd>${new Date(ticket.createdAt).toLocaleString("en-NG")}</dd></div>
  `;

  const attendance = document.querySelector("#done-attendance");
  attendance.hidden = false;
  attendance.innerHTML = `<span aria-hidden="true">ⓘ</span><span>The Portal Unit reviews this request. The ICT team will get back to you shortly.</span>`;
}

const startOverButton = document.querySelector("#portal-start-over");
if (startOverButton) startOverButton.addEventListener("click", portalReset);

/* Called every time the portal page opens. */
function portalEnter() {
  if (!portal.student) portalGoTo(1, { scroll: false });
  initPortalSignIn();
}

/* -------------------------------------------------------------------------- */
/* Boot */
showPage(currentPage(), { push: false, focusHeading: false });
