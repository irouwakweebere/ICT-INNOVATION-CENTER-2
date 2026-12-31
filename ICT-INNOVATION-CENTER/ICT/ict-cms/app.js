
/* ==========================================================================
   CMS client. No framework, no build step: the whole thing is a few hundred
   lines of vanilla JS so it can be read and changed by whoever inherits it.

   Every request goes through api(), which is the only place that knows the
   CMS speaks JSON, and which surfaces the server's own error sentence rather
   than inventing a friendlier one.
   ========================================================================== */

const state = {
  user: null,
  view: "overview",
  content: [],
  requests: [],
  detailId: null,
  filter: { desk: "", status: "" },
  // Whether the CMS can ask the website to accept bookings, and if not, why.
  bridge: { ready: null, website: "", reason: "" },
  site: "",
  // The last reply result, so the confirmation survives the panel rebuild.
  replyNotice: null,
  collections: { units: [], services: [], courses: [] }
};

const $ = (selector) => document.querySelector(selector);
const prefersReducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const motionTimers = new WeakMap();
function animateIn(node, className = "is-entering") {
  if (!node || prefersReducedMotion()) return;
  clearTimeout(motionTimers.get(node));
  node.classList.remove(className);
  void node.offsetWidth;
  node.classList.add(className);
  motionTimers.set(node, setTimeout(() => node.classList.remove(className), 240));
}

const busyButtons = new WeakMap();
function setButtonBusy(button, busy) {
  if (!button) return;
  if (busy) {
    if (!busyButtons.has(button)) busyButtons.set(button, button.style.width);
    const width = button.getBoundingClientRect().width;
    if (width) button.style.width = `${Math.ceil(width)}px`;
    button.setAttribute("aria-busy", "true");
  } else {
    if (busyButtons.has(button)) button.style.width = busyButtons.get(button);
    busyButtons.delete(button);
    button.removeAttribute("aria-busy");
  }
}

const el = (tag, props = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "html") node.innerHTML = value;
    else if (key.startsWith("data-")) node.setAttribute(key, value);
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value);
  }
  for (const child of children) {
    if (child == null) continue;
    node.append(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
};

/* --- Loading skeletons --------------------------------------------------- */

const viewLoads = new WeakMap();
let activeSkeletonToken = null;
const SKELETON_LABELS = {
  approvals: "Loading approvals…", dean: "Loading Dean dashboard…", overview: "Loading overview…", requests: "Loading requests…",
  content: "Loading content…", units: "Loading units…", courses: "Loading training courses…",
  accounts: "Loading accounts…", detail: "Loading request…"
};

function skeletonLine(className = "") {
  return el("span", { class: `skeleton-line${className ? ` ${className}` : ""}`, "aria-hidden": "true" });
}

function skeleton(kind) {
  const shell = el("div", { class: `skeleton-shell skeleton-${kind}`, "data-loading-skeleton": "true", "aria-hidden": "true" });
  if (kind === "overview") {
    const stats = el("div", { class: "grid-3" });
    for (let index = 0; index < 3; index += 1) stats.append(el("div", { class: "stat" }, skeletonLine("skeleton-number"), skeletonLine("skeleton-short")));
    shell.append(stats, el("div", { class: "card skeleton-card" }, skeletonLine("skeleton-heading"), skeletonLine(), skeletonLine("skeleton-short")));
  } else if (kind === "content" || kind === "units" || kind === "courses" || kind === "accounts") {
    for (let index = 0; index < 3; index += 1) shell.append(el("div", { class: "card skeleton-card" }, skeletonLine("skeleton-heading"), skeletonLine(), skeletonLine("skeleton-short")));
  } else if (kind === "detail") {
    for (let index = 0; index < 3; index += 1) shell.append(el("div", { class: "card skeleton-card" }, skeletonLine("skeleton-heading"), skeletonLine(), skeletonLine("skeleton-short")));
  } else {
    for (let index = 0; index < 3; index += 1) shell.append(el("div", { class: "skeleton-row" }, el("div", {}, skeletonLine("skeleton-heading"), skeletonLine("skeleton-short")), skeletonLine("skeleton-badge")));
  }
  return shell;
}

function beginSkeleton(view, kind, { keepFilters = false } = {}) {
  if (!view) return null;
  const token = {};
  viewLoads.set(view, token);
  activeSkeletonToken = token;
  for (const child of [...view.children]) {
    if (!keepFilters || !child.matches(".filters")) child.remove();
  }
  view.setAttribute("aria-busy", "true");
  const announcement = $("#view-loading-status");
  if (announcement) announcement.textContent = SKELETON_LABELS[kind] || "Loading…";
  view.append(skeleton(kind));
  return token;
}

function endSkeleton(view, token) {
  if (!view || viewLoads.get(view) !== token) return false;
  view.querySelectorAll("[data-loading-skeleton]").forEach((node) => node.remove());
  if (activeSkeletonToken === token) {
    const announcement = $("#view-loading-status");
    if (announcement) announcement.textContent = "";
    activeSkeletonToken = null;
  }
  view.setAttribute("aria-busy", "false");
  animateIn(view, "is-handoff");
  return true;
}

function skeletonError(view, token, message, retry) {
  if (!endSkeleton(view, token)) return;
  const button = el("button", { class: "btn btn-quiet btn-small", type: "button", text: "Try again", onclick: retry });
  view.append(el("div", { class: "card skeleton-error" }, el("p", { class: "lede", text: message }), button));
}

/* --- API ------------------------------------------------------------------ */

/**
 * The session for this tab. The cookie is the normal path; this is the fallback
 * for a browser that will not store the cookie — a preview pane refuses, which
 * otherwise signs the user out the moment they click anything.
 *
 * Held in sessionStorage, which is cleared when the tab closes, and never in a
 * URL or a log.
 */
const TOKEN_KEY = "ict_cms_token";

// Kept in a variable as well as in storage.
//
// A preview pane runs the page in a sandbox with no same-origin permission:
// the document has an opaque origin, and localStorage, sessionStorage and even
// document.cookie all THROW there. Anything that only reads storage loses the
// session on the next request, which is exactly "it keeps signing me out".
// The variable survives every request this page makes, and is lost only when
// the page itself is reloaded — a far better failure than losing it on click.
let memoryToken = "";

function heldToken() {
  if (memoryToken) return memoryToken;
  try {
    const stored = sessionStorage.getItem(TOKEN_KEY);
    if (stored) return stored;
  } catch {
    /* no storage */
  }
  // Last resort, and the only thing that survives a reload in a strict sandbox:
  // the page's own address. A sandboxed frame has no storage at all, and both
  // window.name and the URL hash are cleared on reload — but a query string on
  // the frame's src is simply loaded again.
  try {
    const match = location.search.match(/[?&]k=([A-Za-z0-9_-]+)/);
    if (match) return match[1];
  } catch {
    /* nothing */
  }
  return "";
}

function holdToken(token) {
  memoryToken = token || "";

  // Where the token can live, in order of preference:
  //   1. sessionStorage — gone when the tab closes, which is right.
  //   2. the address bar — the only thing that survives a reload in a pane
  //      that refuses storage.
  let stored = false;
  try {
    if (token) sessionStorage.setItem(TOKEN_KEY, token);
    else sessionStorage.removeItem(TOKEN_KEY);
    stored = true;
  } catch {
    /* A sandboxed pane has no storage at all. */
  }

  const url = new URL(location.href);
  if (token && !stored) url.searchParams.set("k", token);
  else url.searchParams.delete("k");

  let inAddressBar = false;
  try {
    // replaceState first: no reload, no extra history entry.
    if (url.toString() !== location.href) history.replaceState(null, "", url.toString());
    inAddressBar = true;
  } catch {
    /* Refused by an opaque-origin frame. Fall through. */
  }

  if (!inAddressBar && token && !stored) {
    // Neither storage nor the history API is available. The pane will reload
    // this frame at some point — an Arena preview does it on its own — and when
    // it does, the token has to be in the address it asks for. A single
    // navigation puts it there; without it the editor is signed out on the
    // next refresh no matter how fast they work.
    try {
      location.replace(url.toString());
    } catch {
      /* Nothing further to try; the in-memory token still covers this page. */
    }
  }
}

async function api(path, options = {}) {
  const token = heldToken();
  const cmsPrefix = window.location.pathname === "/cms" || window.location.pathname.startsWith("/cms/")
    ? "/cms"
    : "";
  const response = await fetch(`${cmsPrefix}/api/${path}`, {
    credentials: "same-origin",
    ...options,
    // Callers pass their own headers; merge rather than replace, or a caller
    // that sets Content-Type silently drops the token.
    headers: {
      "Content-Type": "application/json",
      // Not `Authorization: Bearer`. A preview pane's proxy uses that header
      // for its own access token and consumes it, so the CMS would receive the
      // request with no token and answer 401 — which is what "your session has
      // ended" was really reporting. This header belongs to the CMS alone.
      ...(token ? { "X-CMS-Session": token } : {}),
      ...((options && options.headers) || {})
    }
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!response.ok) {
    // A 401 on an ordinary call means the session died *while the user was
    // working* — the tab was left open past expiry, or the server restarted
    // without the session row. Say that, because it is true and it explains
    // why the page they were on went away.
    //
    // But a 401 from the sign-in call itself is just a wrong password. Showing
    // "Your session has ended" there replaces the one useful sentence ("that
    // email and password do not match") with one that sends the user round the
    // same loop again.
    const isSignInCall = path === "session" && options.method === "POST";
    if (response.status === 401 && state.user && !isSignInCall) {
      holdToken("");
      showSignin("Your session has ended. Sign in again.");
    }
    // Carry the status and the server's code on the error. Without them a
    // caller can only show a sentence: it cannot tell "that address is already
    // registered" (409) from "the server broke" (500), and every attempt to
    // handle one case had to guess from the wording.
    const message = (data && data.error) || `Request failed (${response.status}).`;
    const hint = data && data.hint && response.status === 503 ? data.hint : "";
    throw Object.assign(new Error(hint ? `${message} ${hint}` : message), {
      status: response.status,
      code: (data && data.code) || ""
    });
  }
  return data;
}

/* --- Toast ---------------------------------------------------------------- */

/**
 * Say how something went, in the header, where the page already has a place
 * for it.
 *
 * The dashboard deliberately has no pop-up notices: a box that appears over
 * the work and disappears on a timer is easy to miss and covers the row you
 * were about to read. One quiet line at the top of the view, in the same spot
 * every time, is enough.
 */
function toast(message, kind = "ok") {
  setSaveState(message, kind);
}

function setSaveState(message, kind = "ok") {
  const node = $("#save-state");
  node.textContent = message;
  node.classList.toggle("is-error", kind === "error");
  if (message) setTimeout(() => { if (node.textContent === message) node.textContent = ""; }, 4000);
}

/* --- Password reveal ------------------------------------------------------ */

/**
 * One delegated handler for every eye button, including ones drawn later by
 * the Staff screen. Pressing it swaps the field between `password` and `text`,
 * and the icon swaps with it, so the picture always shows what the press will
 * do rather than what the field currently is.
 *
 * Changing the type does not disturb the value or the caret, and the field
 * keeps `autocomplete` so password managers still recognise it.
 */
function wirePasswordReveal() {
  document.addEventListener("click", (event) => {
    const button = event.target.closest("[data-reveal]");
    if (!button) return;

    const field = document.getElementById(button.dataset.reveal);
    if (!field) return;

    const revealed = field.type === "text";
    field.type = revealed ? "password" : "text";
    button.setAttribute("aria-pressed", String(!revealed));
    button.setAttribute("aria-label", revealed ? "Show password" : "Hide password");
    button.title = revealed ? "Show password" : "Hide password";

    // Keep the caret where it was, so revealing mid-typing is not disruptive.
    if (!revealed) {
      const end = field.value.length;
      field.focus();
      field.setSelectionRange(end, end);
    }
  });
}

wirePasswordReveal();

/** The markup for an eye button, for fields built in JavaScript. */
function eyeButton(fieldId) {
  const button = el("button", {
    class: "eye",
    type: "button",
    "data-reveal": fieldId,
    "aria-label": "Show password",
    "aria-pressed": "false",
    title: "Show password"
  });
  button.innerHTML =
    '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false">' +
    '<path class="eye-open" d="M1.5 12S5.4 5.5 12 5.5 22.5 12 22.5 12 18.6 18.5 12 18.5 1.5 12 1.5 12Z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>' +
    '<circle class="eye-open" cx="12" cy="12" r="3.2" fill="none" stroke="currentColor" stroke-width="1.6"/>' +
    '<path class="eye-shut" d="M3 3l18 18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>' +
    '<path class="eye-shut" d="M9.9 5.8A10.6 10.6 0 0 1 12 5.5c6.6 0 10.5 6.5 10.5 6.5a17.6 17.6 0 0 1-3.3 4M6.3 7.8A17.5 17.5 0 0 0 1.5 12S5.4 18.5 12 18.5a10.4 10.4 0 0 0 3.9-.7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>' +
    "</svg>";
  return button;
}

/** A password input with its eye, for fields built in JavaScript. */
function passwordField(props = {}) {
  const wrapper = el("div", { class: "password-field" });
  const input = el("input", { type: "password", ...props });
  input.id = props.id || `pw-${Math.random().toString(36).slice(2, 8)}`;
  wrapper.append(input, eyeButton(input.id));
  return { wrapper, input };
}

/* --- Sign in -------------------------------------------------------------- */

function showSignin(message) {
  state.user = null;
  $("#app").hidden = true;
  $("#signin").hidden = false;
  // Whatever card was showing, a sign-in screen means the sign-in card.
  for (const selector of ["#register-form", "#forgot-form", "#reset-form"]) {
    const card = $(selector);
    if (card) card.hidden = true;
  }
  const signinForm = $("#signin-form");
  if (signinForm) signinForm.hidden = false;
  const status = $("#signin-status");
  status.textContent = message || "";
  status.className = `form-status${message ? " is-error" : ""}`;
}

/**
 * Each staff member signs in and lands on their own unit's queue.
 *
 *   admin  — Overview (every unit), and every tab
 *   unit   — Requests, scoped by the server to their unit; no site content
 */
function landingView(user) {
  // The director lands on the queue only they can clear: requests waiting for
  // approval, plus people waiting for an account. A unit officer lands on their
  // own queue, which by then holds only work the director has already let
  // through, and only for their unit — the server scopes it, not this page.
  //
  // The server sends `landing` with the session so this rule lives in one
  // place; the fallback keeps an older tab working.
  if (user && user.landing) return user.landing;
  return user.admin ? "approvals" : user.readOnly ? "dean" : "requests";
}

function showApp(user) {
  state.user = user;
  $("#signin").hidden = true;
  $("#app").hidden = false;

  // Say who they are and which unit they answer for.
  const unitName = user.director
    ? "All units · director review"
    : user.readOnly ? "Portal Unit · read only" : user.desk ? titleCase(user.desk) + " Unit" : "All units";
  $("#who").textContent = user.name ? `${user.name} · ${unitName}` : `${user.email} · ${unitName}`;
  $("#db-label").textContent = user.admin ? "administrator" : user.director ? "director · read-only outside Innovation" : unitName;

  applyPermissions(user);

  state.view = landingView(user);
  state.filter.desk = user.desk || "";
  selectView(state.view);
}

/** Show only the tabs this person can actually use. */
function applyPermissions(user) {
  const allowed = user.admin
    ? ["dean", "approvals", "overview", "requests", "content", "units", "courses", "accounts"]
    : user.director
      ? ["overview", "requests"]
      : user.readOnly
        ? ["dean"]
        : ["requests"];

  for (const button of document.querySelectorAll(".nav-item")) {
    button.hidden = !allowed.includes(button.dataset.view);
  }

  // An admin who is also filling a unit role still sees the desk filter; a
  // unit officer never needs it, because the server pins them to their desk.
  state.canChooseDesk = Boolean(user.admin || user.director);
}

function titleCase(value) {
  return String(value || "").charAt(0).toUpperCase() + String(value || "").slice(1);
}

function isPortalTicket(request) {
  return Boolean(request && request.kind === "portal-ticket" && request.desk === "portal");
}

function canManagePortal() {
  // The server returns portalStaff only for an editor attached to the Portal
  // desk. Admin/Dean/HOD/director sessions deliberately get no action controls.
  return Boolean(state.user && state.user.portalStaff === true);
}

function isDirectorReviewer() {
  return Boolean(state.user && state.user.role === "director");
}

/** Mirror the server's unit-level edit rule for the detail and booking cards. */
function canEditRequest(request) {
  if (!state.user || !request) return false;
  if (state.user.admin) return !isPortalTicket(request);
  if (isDirectorReviewer()) return request.desk === "innovation";
  if (state.user.readOnly) return false;
  if (isPortalTicket(request)) return canManagePortal();
  return true;
}

/**
 * Sign in.
 *
 * Bound to a click, not a form submit: a sandboxed preview pane blocks form
 * submission outright, and the user pressing "Sign in" would see nothing
 * happen. The form's submit event is still handled, so pressing Enter in a
 * normal browser works the same as before.
 */
async function submitSignin(form, button) {
  const status = $("#signin-status");
  // Read the two fields directly. FormData(form) needs form participation,
  // which a sandboxed pane can refuse; two inputs do not need it.
  const data = {
    email: String((form.querySelector("input[name=email]") || {}).value || "").trim(),
    password: String((form.querySelector("input[name=password]") || {}).value || "")
  };

  button.disabled = true;
  setButtonBusy(button, true);
  button.textContent = "Signing in…";
  status.textContent = "";
  status.className = "form-status";

  try {
    const result = await api("session", { method: "POST", body: JSON.stringify(data) });
    holdToken(result.token);
    form.reset();
    showApp(result.user);
  } catch (error) {
    status.textContent = error.message;
    status.className = "form-status is-error";
  } finally {
    button.disabled = false;
    setButtonBusy(button, false);
    button.textContent = "Sign in";
  }
}

/* --- Forgot password ------------------------------------------------------ */

/** What is in the address bar, if anything: `?reset=<token>`. */
function resetTokenFromAddress() {
  try {
    const match = location.search.match(/[?&]reset=([A-Za-z0-9]+)/);
    return match ? match[1] : "";
  } catch {
    return "";
  }
}

let activeResetToken = "";

/**
 * Open the reset card for a token.
 *
 * The page asks the server whether the link is still good before showing a
 * password field. A dead link says so straight away rather than letting the
 * person type a new password twice and then be refused.
 */
async function openReset(token) {
  activeResetToken = token;
  showCard("reset");
  const status = $("#reset-status");
  const submit = $("#reset-submit");
  const who = $("#reset-who");
  status.textContent = "Checking the link…";
  status.className = "form-status";
  submit.disabled = true;

  try {
    const answer = await api(`reset/${encodeURIComponent(token)}`);
    if (!answer.valid) {
      status.textContent = answer.reason || "That link is not valid. Ask for a new one.";
      status.className = "form-status is-error";
      submit.disabled = true;
      return;
    }
    who.textContent = `Choose a new password for ${answer.email}. You will use it the next time you sign in.`;
    status.textContent = "";
    submit.disabled = false;
    $("#reset-password").focus();
  } catch (error) {
    status.textContent = error.message;
    status.className = "form-status is-error";
  }
}

on("#show-forgot", "click", (event) => {
  // The link carries href="?view=forgot" so it works before the script loads.
  // Once the script is running, take over: no navigation, no reload.
  event.preventDefault();
  showForgetScreen();
});

/** Put the address bar in step, so a refresh reopens this screen. */
function setViewParam(view) {
  try {
    const url = new URL(location.href);
    if (view) url.searchParams.set("view", view);
    else url.searchParams.delete("view");
    history.replaceState(null, "", url.toString());
  } catch { /* a sandboxed pane may refuse; the screen still changed */ }
}

function showForgetScreen() {
  showCard("forgot");
  setViewParam("forgot");
  const status = $("#forgot-status");
  if (status) {
    status.textContent = "";
    status.className = "form-status";
  }
}
on("#forgot-back", "click", () => { setViewParam(""); showCard("signin"); });
on("#reset-back", "click", () => {
  // Drop the token from the address so a refresh does not reopen a spent link.
  try {
    const url = new URL(location.href);
    url.searchParams.delete("reset");
    history.replaceState(null, "", url.toString());
  } catch { /* fine */ }
  activeResetToken = "";
  showCard("signin");
});

async function submitForgot(form, button) {
  const status = $("#forgot-status");
  const email = String((form.querySelector("input[name=email]") || {}).value || "").trim();

  if (!email) {
    status.textContent = "Enter the email address you registered with.";
    status.className = "form-status is-error";
    return;
  }

  button.disabled = true;
  button.textContent = "Sending…";
  status.textContent = "";
  status.className = "form-status";
  try {
    const answer = await api("forgot", { method: "POST", body: JSON.stringify({ email }) });
    status.textContent = answer.message;
    status.className = "form-status is-ok";
    form.reset();
  } catch (error) {
    status.textContent = error.message;
    status.className = "form-status is-error";
  } finally {
    button.disabled = false;
    button.textContent = "Send the link";
  }
}

on("#forgot-submit", "click", (event) => {
  event.preventDefault();
  submitForgot($("#forgot-form"), event.currentTarget);
});
on("#forgot-form", "submit", (event) => {
  event.preventDefault();
  submitForgot(event.currentTarget, $("#forgot-submit"));
});

async function submitReset(button) {
  const status = $("#reset-status");
  const password = $("#reset-password").value;
  const confirm = $("#reset-confirm").value;

  if (password.length < 10) {
    status.textContent = "Use a password of at least 10 characters.";
    status.className = "form-status is-error";
    return;
  }
  if (password !== confirm) {
    status.textContent = "The two passwords do not match.";
    status.className = "form-status is-error";
    return;
  }
  if (!activeResetToken) {
    status.textContent = "That link is not valid. Ask for a new one.";
    status.className = "form-status is-error";
    return;
  }

  button.disabled = true;
  button.textContent = "Saving…";
  try {
    const answer = await api(`reset/${encodeURIComponent(activeResetToken)}`, {
      method: "POST",
      body: JSON.stringify({ password, confirm })
    });
    status.textContent = answer.message;
    status.className = "form-status is-ok";
    $("#reset-form").reset();
    activeResetToken = "";
    // The reset signed every session out, this tab included; go to sign-in.
    try {
      const url = new URL(location.href);
      url.searchParams.delete("reset");
      history.replaceState(null, "", url.toString());
    } catch { /* fine */ }
    setTimeout(() => showCard("signin"), 2500);
  } catch (error) {
    status.textContent = error.message;
    status.className = "form-status is-error";
  } finally {
    button.disabled = false;
    button.textContent = "Save the new password";
  }
}

on("#reset-submit", "click", (event) => {
  event.preventDefault();
  submitReset(event.currentTarget);
});

/* --- Registration form ---------------------------------------------------- */

/**
 * Show one card and hide the other.
 *
 * Both cards live inside `#signin`, which is the whole sign-in screen — the
 * element `showApp` hides once someone is in. So this toggles the two forms
 * inside it, never the container itself: hiding the container hid both cards,
 * and pressing "Register" appeared to do nothing.
 */
/**
 * Bind a click (or submit) handler to an element, tolerating its absence.
 *
 * These run at page load. If one line threw — an id renamed in the HTML, an
 * older cached copy of the page, a partial load — every binding after it would
 * silently never happen, and a button would sit there doing nothing while
 * looking perfectly normal. That is exactly the failure this screen must not
 * have. `on()` reports the problem and carries on.
 */
function on(selector, event, handler) {
  const node = document.querySelector(selector);
  if (!node) {
    console.error(`[cms] control not found: ${selector}`);
    return null;
  }
  node.addEventListener(event, handler);
  return node;
}

const CARDS = {
  signin: "#signin-form",
  register: "#register-form",
  forgot: "#forgot-form",
  reset: "#reset-form"
};

function showCard(which, focusSelector) {
  for (const [name, selector] of Object.entries(CARDS)) {
    const card = $(selector);
    if (card) {
      const wasHidden = card.hidden;
      card.hidden = name !== which;
      if (name === which && wasHidden) animateIn(card);
    }
  }
  const target = focusSelector || (which === "register" ? "#register-form input[name=name]"
    : which === "forgot" ? "#forgot-form input[name=email]"
    : which === "reset" ? "#reset-password"
    : "#signin-form input[name=email]");
  const field = document.querySelector(target);
  if (field) field.focus();
}

on("#show-register", "click", () => {
  showCard("register");
  setViewParam("register");
  $("#register-status").textContent = "";
  loadOffices();
});
on("#show-signin", "click", () => { setViewParam(""); showCard("signin"); });

let officesLoaded = false;
async function loadOffices() {
  if (officesLoaded) return;
  try {
    const data = await api("register");           // GET: the offices to offer
    const select = $("#register-office");
    for (const office of data.offices || []) {
      const option = document.createElement("option");
      option.value = office.id;
      option.textContent = office.label;
      select.append(option);
    }
    officesLoaded = true;
  } catch {
    /* The form still submits; the server validates the office it is sent. */
  }
}

async function submitRegister(form, button) {
  const status = $("#register-status");
  const data = {
    name: String((form.querySelector("input[name=name]") || {}).value || "").trim(),
    email: String((form.querySelector("input[name=email]") || {}).value || "").trim(),
    office: String((form.querySelector("select[name=office]") || {}).value || ""),
    password: String((form.querySelector("input[name=password]") || {}).value || "")
  };

  status.textContent = "";
  status.className = "form-status";

  if (!data.name || !data.email || !data.office || !data.password) {
    status.textContent = "Fill in every field, including the office you work in.";
    status.className = "form-status is-error";
    return;
  }
  if (data.password.length < 10) {
    status.textContent = "Use a password of at least 10 characters.";
    status.className = "form-status is-error";
    return;
  }

  button.disabled = true;
  button.textContent = "Sending…";
  try {
    const result = await api("register", { method: "POST", body: JSON.stringify(data) });
    form.reset();
    // Not signed in — and that is the point. Say what happens next, and put
    // the sign-in card one click away so they are not left on a dead form.
    status.textContent =
      result.message || "Registration received. An administrator has to approve it before you can sign in.";
    status.className = "form-status is-ok";
    toast("Registration sent. An administrator has to approve it.");
    setTimeout(() => showCard("signin"), 4000);
  } catch (error) {
    status.textContent = error.message;
    status.className = "form-status is-error";

    // "An account with that email already exists" is where people get stuck:
    // they cannot tell whether they finished registering, whether an
    // administrator approved them, or whether they should be resetting a password. Ask for
    // the detail (no password, no name) and say which of those it is.
    if (error.status === 409) {
      try {
        const state = await api(`register/status?email=${encodeURIComponent(data.email)}`);
        if (state.known) {
          status.textContent = state.message;
          if (state.canSignIn) {
            // Straight into the reset flow, with the address already filled in.
            const goToReset = el("button", {
              class: "btn btn-quiet btn-small",
              type: "button",
              text: "Use \"Forgot password\" for this address"
            });
            goToReset.addEventListener("click", () => {
              showCard("forgot");
              const field = $("#forgot-email");
              if (field) {
                field.value = data.email;
                field.focus();
              }
            });
            status.append(" ", goToReset);
          } else if (state.status === "pending" || state.status === "rejected") {
            // There is nothing to reset on an account that was never approved.
            // Sending them to a password form would waste their time.
            status.className = "form-status is-warn";
          }
        }
      } catch {
        /* Keep the server's own sentence if the lookup itself fails. */
      }
    }
  } finally {
    button.disabled = false;
    button.textContent = "Request an account";
  }
}

on("#register-submit", "click", (event) => {
  event.preventDefault();
  submitRegister($("#register-form"), event.currentTarget);
});
on("#register-form", "submit", (event) => {
  event.preventDefault();
  submitRegister(event.currentTarget, $("#register-submit"));
});

on("#signin-submit", "click", (event) => {
  event.preventDefault();
  const form = $("#signin-form");
  submitSignin(form, event.currentTarget);
});

// Enter inside the form, where form submission is permitted.
on("#signin-form", "submit", (event) => {
  event.preventDefault();
  submitSignin(event.currentTarget, $("#signin-submit"));
});

on("#signout", "click", async () => {
  try {
    await api("session", { method: "DELETE" });
  } catch {
    /* Signing out locally is enough even if the call fails. */
  }
  holdToken("");
  showSignin("");
  state.user = null;
});

/* --- Navigation ----------------------------------------------------------- */

const VIEW_META = {
  approvals: { title: "Approvals", lede: "Requests and account registrations waiting for an authorised administrator." },
  dean: { title: "Dean dashboard", lede: "Portal reports for read-only review. Portal staff manage the next steps." },
  overview: { title: "Overview", lede: "What needs attention across the site." },
  requests: { title: "Requests", lede: "Requests sent to your unit." },
  content: { title: "Content", lede: "Every editable word on the public site." },
  units: { title: "Units", lede: "The nine teams listed on the home page." },
  courses: { title: "Training", lede: "Courses, fees and durations." },
  accounts: { title: "Staff", lede: "Who can sign in, and which unit they answer for." }
};

const VIEW_NODES = {
  approvals: "#view-approvals",
  dean: "#view-dean",
  overview: "#view-overview",
  requests: "#view-requests",
  content: "#view-content",
  units: "#view-units",
  courses: "#view-courses",
  accounts: "#view-accounts"
};

/** Switch to a view, updating the nav, the heading and the panel. */
function selectView(view) {
  state.view = view;

  for (const button of document.querySelectorAll(".nav-item")) {
    button.classList.toggle("is-active", button.dataset.view === view);
  }
  for (const [name, selector] of Object.entries(VIEW_NODES)) {
    const node = $(selector);
    if (node) {
      const wasHidden = node.hidden;
      node.hidden = name !== view;
      if (name === view && wasHidden) animateIn(node);
    }
  }

  const meta = VIEW_META[view] || VIEW_META.requests;
  $("#view-title").textContent = meta.title;
  $("#view-lede").textContent = state.user && state.user.director && view === "requests"
    ? "Every unit’s requests, responses, and history. Read-only outside Innovation."
    : meta.lede;

  loadView(view);
}

document.querySelectorAll(".nav-item").forEach((button) => {
  button.addEventListener("click", () => selectView(button.dataset.view));
});

async function loadView(view) {
  try {
    if (view === "approvals") await renderApprovals();
    else if (view === "dean") await renderDeanDashboard();
    else if (view === "overview") await renderOverview();
    else if (view === "requests") await renderRequests();
    else if (view === "content") await renderContent();
    else if (view === "units") await renderCollections("units");
    else if (view === "courses") await renderCollections("courses");
    else if (view === "accounts") await renderAccounts();
  } catch (error) {
    toast(error.message, "error");
  }
}

/* --- Dean dashboard ------------------------------------------------------- */

/**
 * A read-only view of every Portal report. The row opens the same detail panel
 * as the staff queue, but openRequest() removes every mutation control for
 * admin/Dean/HOD/director sessions. No Visit/Payment action is rendered here.
 */
async function renderDeanDashboard() {
  const view = $("#view-dean");
  const token = beginSkeleton(view, "dean");
  let data;
  try { data = await api("requests?desk=portal"); } catch (error) {
    skeletonError(view, token, error.message, renderDeanDashboard);
    return;
  }
  if (!endSkeleton(view, token)) return;

  const rows = (data.requests || []).filter((request) => isPortalTicket(request));
  view.append(
    el("div", { class: "approvals-head" },
      el("p", { class: "lede", text: rows.length
        ? `${rows.length} Portal report${rows.length === 1 ? "" : "s"}. Read-only visibility for Dean/HOD/director; Portal staff handle Visit required and Payment required actions.`
        : "No Portal reports have been submitted yet." }),
      el("button", { class: "btn btn-quiet btn-small", type: "button", text: "Refresh", onclick: () => renderDeanDashboard() })
    ),
    el("p", { class: "read-only-banner", text: "Read-only dashboard · no status, reply, or next-step controls are available here." })
  );

  if (!rows.length) {
    view.append(el("div", { class: "empty", text: "The Portal queue is clear." }));
    return;
  }
  for (const request of rows) {
    view.append(
      el("button", {
        class: "request-row",
        type: "button",
        "aria-label": `Read ${request.title} (read only)`,
        onclick: () => openRequest(request.id)
      },
        el("div", {},
          el("p", { class: "request-title", text: request.title }),
          el("p", { class: "request-meta" },
            el("span", { text: request.who }),
            el("span", { text: request.desk }),
            el("span", { text: new Date(request.createdAt).toLocaleDateString("en-GB", { day: "numeric", month: "short" }) })
          )
        ),
        el("span", { class: `badge badge-${request.status}`, text: `${request.status} · read only` })
      )
    );
  }
}

/* --- Approvals ------------------------------------------------------------ */

/**
 * The director's queue.
 *
 * Two things wait here: new meeting bookings, and anything at "new" that will
 * later belong to a unit. The meetings are listed first and in full, because
 * approving one is the only thing that lets a unit start work on it.
 *
 * Each row can be opened to read the request properly, but the quick decision
 * is right here — a director clearing a morning's requests should not have to
 * open seven panels.
 */
async function renderApprovals() {
  const view = $("#view-approvals");
  const token = beginSkeleton(view, "approvals");
  let data, registrations;
  try {
    [data, registrations] = await Promise.all([api("requests?status=new"), fetchPendingRegistrations()]);
  } catch (error) {
    skeletonError(view, token, error.message, renderApprovals);
    return;
  }
  if (!endSkeleton(view, token)) return;

  // Only what is genuinely waiting on the director. Meeting bookings need a
  // signature; Portal reports go directly to Portal staff and are read-only
  // here. The server says so on each row, so other desks never appear here.
  const rows = (data.requests || []).filter((row) => row.status === "new" && row.needsApproval !== false && row.kind !== "portal-ticket");

  view.append(
    el("div", { class: "approvals-head" },
      el("p", { class: "lede", text: rows.length
        ? `${rows.length} request${rows.length === 1 ? "" : "s"} waiting for you. Approving a facility or outside booking sends it to the Innovation Unit. Portal reports go directly to the Portal staff queue and are read-only here. Everything else goes straight to its own unit.`
        : "No requests are waiting for you." }),
      el("button", { class: "btn btn-quiet btn-small", type: "button", text: "Refresh", onclick: () => renderApprovals() })
    )
  );

  // A registration is not a row in the requests table — it is a person waiting
  // in the staff table — so it is fetched separately. Do it first, because the
  // "queue is clear" line below has to know whether anything is waiting at all.
  const { pending, choices: unitChoices } = registrations;

  if (!rows.length && !pending.length) {
    view.append(el("div", { class: "empty", text: "The queue is clear." }));
    return;
  }

  // Meetings first: they are time-bound, and a slot is held by nothing until
  // an authorised approver accepts the request and the unit accepts it.
  const meetings = rows.filter((row) => row.kind === "meeting-booking");
  const others = rows.filter((row) => row.kind !== "meeting-booking");

  if (meetings.length) {
    view.append(el("h2", { class: "approvals-group", text: "Meeting requests" }));
    for (const row of meetings) view.append(renderApprovalRow(row));
  }
  if (others.length) {
    view.append(el("h2", { class: "approvals-group", text: "Other requests" }));
    for (const row of others) view.append(renderApprovalRow(row));
  }
  // People asking for an account. An administrator is the one who says yes, so
  // they belong on this screen, not buried under Staff.
  if (pending.length) renderRegistrations(view, pending, unitChoices);
}

/**
 * Registrations waiting for an administrator.
 *
 * Two decisions matter here and the administrator makes both: whether this person
 * gets in, and which unit they answer for. The second one is offered because a
 * person usually knows the office they sit in but not the name this system
 * files it under.
 */
/**
 * Ask for the people waiting, and for the list of units to put beside them.
 *
 * The server sends both because it is the one that knows the units. An earlier
 * version read the units from `state.collections`, which is only filled when
 * the Units screen is opened — so on a fresh sign-in the picker below held one
 * entry, "Administrator", and every approval handed out admin rights.
 */
async function fetchPendingRegistrations() {
  try {
    const data = await api("registrations");
    return { pending: data.pending || [], choices: data.choices || [] };
  } catch {
    return { pending: [], choices: [] }; // not an admin, or screen unavailable
  }
}

function renderRegistrations(view, pending, unitChoices) {
  if (!pending.length) return;

  view.append(
    el("h2", { class: "approvals-group", text: `New accounts (${pending.length})` }),
    el("p", { class: "lede", text: "Each person asked to join. Choose their unit or read-only Portal office, then approve." })
  );

  // Straight from the server: the administrator office first, then every unit.
  // Never fall back to a one-entry list — that is how an officer ended up
  // being approved as an administrator during testing.
  const choices = unitChoices.length
    ? unitChoices
    : [{ id: "", label: "No units available — check the database", role: "editor" }];

  for (const person of pending) {
    const card = el("article", { class: "approval-card" });
    card.append(
      el("div", { class: "approval-main" },
        el("h3", { text: person.name || person.email }),
        el("p", { class: "approval-meta", text: `${person.email} · asked for ${person.askedForLabel || person.askedFor || "—"}` })
      )
    );

    const select = el("select", { class: "input", "aria-label": `Unit for ${person.email}` });
    // Never default an unmatched request to the first choice: the first choice
    // is Administrator. Require an explicit, safe selection instead.
    select.append(el("option", { value: "", text: "Choose access level" }));
    for (const choice of choices) {
      select.append(el("option", { value: choice.id, text: choice.label }));
    }
    // Set the value *after* the options are in the element. Marking an option
    // `.selected` before appending it is discarded when the select is inserted.
    select.value = choices.some((c) => c.id === person.askedFor) ? person.askedFor : "";

    // Say out loud what approving will do, so the picker cannot be misread.
    const willGrant = el("p", { class: "approval-meta" });
    const describeGrant = () => {
      const chosen = choices.find((c) => c.id === select.value);
      willGrant.textContent = !chosen
        ? "Choose an access level before approving."
        : chosen.role === "admin"
          ? "Approving gives this person administrator access — every unit and account administration."
          : chosen.role === "director"
            ? "Approving gives all-unit visibility; read-only outside Innovation."
            : ["dean", "hod"].includes(chosen.role)
              ? "Approving gives read-only access to Portal reports only."
              : `Approving gives access to ${chosen.label} only.`;
    };
    describeGrant();
    select.addEventListener("change", describeGrant);

    const actions = el("div", { class: "approval-actions" });
    const approve = el("button", {
      class: "btn btn-primary btn-small",
      type: "button",
      text: "Approve",
      onclick: async () => {
        if (!select.value) {
          toast("Choose a unit before approving.", "error");
          return;
        }
        approve.disabled = true;
        try {
          const chosen = choices.find((c) => c.id === select.value) || {};
          await api(`registrations/${encodeURIComponent(person.id)}/approve`, {
            method: "POST",
            body: JSON.stringify({
              role: chosen.role || "editor",
              desk: chosen.desk !== undefined ? chosen.desk : select.value
            })
          });
          toast(`${person.email} can now sign in.`);
          renderApprovals();
        } catch (error) {
          toast(error.message, "error");
          approve.disabled = false;
        }
      }
    });
    const reject = el("button", {
      class: "btn btn-quiet btn-small",
      type: "button",
      text: "Refuse",
      onclick: async () => {
        reject.disabled = true;
        try {
          await api(`registrations/${encodeURIComponent(person.id)}/reject`, { method: "POST", body: "{}" });
          toast(`${person.email} was refused.`);
          renderApprovals();
        } catch (error) {
          toast(error.message, "error");
          reject.disabled = false;
        }
      }
    });

    // `willGrant` sits directly under the picker it describes; the buttons go
    // in their own row.
    actions.append(approve, reject);
    card.append(select, willGrant, actions);
    view.append(card);
  }
}

/** One request, with the decision beside it. */
function renderApprovalRow(request) {
  const payload = request.payload || {};
  const when = payload.dateLabel && payload.timeLabel
    ? `${payload.dateLabel} · ${payload.timeLabel}`
    : [payload.date, payload.timeLabel || payload.time].filter(Boolean).join(" · ");

  const row = el("div", { class: "approval" });

  row.append(
    el("div", { class: "approval-main" },
      el("p", { class: "request-title", text: request.title }),
      el("p", { class: "request-meta" },
        el("span", { text: request.who }),
        el("span", { text: request.desk }),
        ...(when ? [el("span", { text: when })] : [])
      ),
      ...(payload.description ? [el("p", { class: "approval-detail", text: payload.description })] : []),
      ...(payload.department ? [el("p", { class: "approval-detail", text: payload.department })] : [])
    )
  );

  const actions = el("div", { class: "approval-actions" });
  const open = el("button", { class: "btn btn-quiet btn-small", type: "button", text: "Open", onclick: () => openRequest(request.id) });
  actions.append(open);

  const isMeeting = request.kind === "meeting-booking";

  // Portal reports are never a director action. Keep this guard even if an old
  // row still carries a legacy needsApproval flag.
  if (isPortalTicket(request)) {
    actions.append(el("span", { class: "approval-blocked", text: "Read-only reviewer view · Portal staff manage this report." }));
    row.append(actions);
    return row;
  }

  if (!isMeeting) {
    const release = el("button", { class: "btn btn-primary btn-small", type: "button", text: "Send to unit" });
    release.addEventListener("click", async () => {
      release.disabled = true;
      try {
        await api(`requests/${encodeURIComponent(request.id)}`, {
          method: "PATCH",
          body: JSON.stringify({ status: "in-progress" })
        });
        await api(`requests/${encodeURIComponent(request.id)}/events`, {
          method: "POST",
          body: JSON.stringify({ kind: "approved", detail: `approved by the director · released to the ${deskName(request.desk)} unit` })
        }).catch(() => {});
        toast(`${request.id} released to the ${deskName(request.desk)} unit.`);
        await renderApprovals();
      } catch (error) {
        toast(error.message, "error");
        release.disabled = false;
      }
    });
    actions.append(release);
    row.append(actions);
    return row;
  }

  if (state.bridge && state.bridge.ready === false) {
    actions.append(el("span", { class: "approval-blocked", text: "Decisions are switched off — see the request for why." }));
  } else if (isMeeting) {
    const approve = el("button", { class: "btn btn-primary btn-small", type: "button", text: "Approve" });
    const decline = el("button", { class: "btn btn-quiet btn-small", type: "button", text: "Decline" });

    approve.addEventListener("click", async () => {
      approve.disabled = true;
      decline.disabled = true;
      try {
        await api(`requests/${encodeURIComponent(request.id)}/decision`, {
          method: "POST",
          body: JSON.stringify({ action: "approve" })
        });
        toast(`${request.id} approved — it is now in the Innovation Unit's queue.`);
        await renderApprovals();
      } catch (error) {
        toast(error.message, "error");
        approve.disabled = false;
        decline.disabled = false;
      }
    });

    decline.addEventListener("click", async () => {
      const reason = window.prompt("Why is this request being declined? The client will read this.");
      if (reason === null) return;
      approve.disabled = true;
      decline.disabled = true;
      try {
        await api(`requests/${encodeURIComponent(request.id)}/decision`, {
          method: "POST",
          body: JSON.stringify({ action: "decline", note: reason, notify: true })
        });
        toast(`${request.id} declined and the client told.`);
        await renderApprovals();
      } catch (error) {
        toast(error.message, "error");
        approve.disabled = false;
        decline.disabled = false;
      }
    });

    actions.append(approve, decline);
  } else {
    actions.append(el("span", { class: "approval-blocked", text: "Open to review." }));
  }

  row.append(actions);
  return row;
}

/* --- Overview ------------------------------------------------------------- */

async function renderOverview() {
  const view = $("#view-overview");
  const token = beginSkeleton(view, "overview");
  let data;
  try { data = await api("overview"); } catch (error) {
    skeletonError(view, token, error.message, renderOverview);
    return;
  }
  if (!endSkeleton(view, token)) return;

  if (!data.database.ok) {
    view.append(
      el("div", { class: "card" },
        el("h2", { text: "Database not reachable" }),
        el("p", { class: "lede", text: data.database.reason || "The database did not answer." })
      )
    );
  }

  const totals = data.totals || {};
  const stats = el("div", { class: "grid-3" });
  for (const [status, label] of [["new", "New"], ["approved", "Approved"], ["accepted", "Accepted"], ["sent", "Sent"], ["declined", "Declined"]]) {
    stats.append(
      el("div", { class: "stat" },
        el("p", { class: "stat-value", text: String(totals[status] || 0) }),
        el("p", { class: "stat-label", text: label })
      )
    );
  }
  view.append(stats);

  const byDesk = el("div", { class: "card" }, el("h2", { text: "By desk" }));
  const rows = Object.entries(data.counts || {});
  if (!rows.length) {
    byDesk.append(el("p", { class: "lede", text: "No requests yet." }));
  } else {
    for (const [desk, counts] of rows.sort()) {
      const line = Object.entries(counts).map(([status, n]) => `${n} ${status}`).join(" · ");
      byDesk.append(
        el("div", { class: "request-row is-static" },
          el("div", {}, el("p", { class: "request-title", text: desk })),
          el("p", { class: "request-meta", text: line })
        )
      );
    }
  }
  view.append(byDesk);

  view.append(
    el("div", { class: "card" },
      el("h2", { text: "System" }),
      el("p", { class: "lede", text: `Database: ${data.database.label}` }),
      el("p", { class: "lede", text: `Editor accounts: ${data.editors}` })
    )
  );
}

/* --- Requests ------------------------------------------------------------- */

// Every desk that can receive a request. The order is the order officers and
// the director read them in, so it matches the site's own unit list.
const DESKS = ["", "portal", "innovation", "website", "webometrics", "metrics", "customer", "training", "networking", "hardware", "software"];

/** A desk name as a person would write it, for labels and empty states. */
const DESK_NAMES = {
  portal: "Portal",
  innovation: "Innovation",
  website: "Website",
  webometrics: "Webometrics",
  metrics: "Webometrics (legacy)",
  customer: "Customer Service",
  training: "Training",
  networking: "Networking",
  hardware: "Hardware",
  software: "Software"
};

function deskName(desk) {
  return DESK_NAMES[desk] || (desk ? desk.charAt(0).toUpperCase() + desk.slice(1) : "");
}

async function renderRequests() {
  const view = $("#view-requests");
  const token = beginSkeleton(view, "requests", { keepFilters: true });

  // Keep the actual filter controls mounted during a refresh so keyboard focus
  // stays on the select a person just used (including when requests race).
  let filters = view.querySelector(".filters");
  if (!filters) {
    const deskSelect = el("select", { name: "desk" });
    for (const desk of DESKS) deskSelect.append(el("option", { value: desk, text: desk ? deskName(desk) : "All desks" }));
    deskSelect.addEventListener("change", () => {
      state.filter.desk = deskSelect.value;
      renderRequests();
    });

    const statusSelect = el("select", { name: "status" });
    for (const status of ["", "new", "approved", "accepted", "sent", "declined", "in-progress", "closed"]) {
      statusSelect.append(el("option", { value: status, text: status || "Any status" }));
    }
    statusSelect.addEventListener("change", () => {
      state.filter.status = statusSelect.value;
      renderRequests();
    });

    filters = el("div", { class: "filters" });
    if (state.canChooseDesk) filters.append(el("label", { class: "filter-field" }, "Desk", deskSelect));
    else filters.append(el("div", { class: "filter-field" }, el("span", { class: "filter-label", text: "Showing" }), el("p", { class: "filter-pinned", text: `${titleCase(state.user.desk)} Unit only` })));
    filters.append(el("label", { class: "filter-field" }, "Status", statusSelect));
    view.prepend(filters);
  }
  const deskSelect = filters.querySelector('select[name="desk"]');
  const statusSelect = filters.querySelector('select[name="status"]');
  if (deskSelect) deskSelect.value = state.filter.desk;
  if (statusSelect) statusSelect.value = state.filter.status;

  const query = new URLSearchParams();
  if (state.filter.desk) query.set("desk", state.filter.desk);
  if (state.filter.status) query.set("status", state.filter.status);

  let data;
  try { data = await api(`requests${query.toString() ? `?${query}` : ""}`); } catch (error) {
    skeletonError(view, token, error.message, renderRequests);
    return;
  }
  if (!endSkeleton(view, token)) return;
  state.requests = data.requests;

  if (!data.requests.length) {
    view.append(el("div", { class: "empty", text: state.canChooseDesk
      ? "No requests match this filter."
      : `Nothing has come to the ${titleCase(state.user.desk)} Unit yet.` }));
    return;
  }

  for (const request of data.requests) {
    view.append(
      el("button", {
        class: "request-row",
        type: "button",
        onclick: () => openRequest(request.id)
      },
        el("div", {},
          el("p", { class: "request-title", text: request.title }),
          el("p", { class: "request-meta" },
            el("span", { text: request.who }),
            el("span", { text: request.desk }),
            el("span", { text: new Date(request.createdAt).toLocaleDateString("en-GB", { day: "numeric", month: "short" }) })
          )
        ),
        el("span", { class: `badge badge-${request.status}`, text: request.status })
      )
    );
  }
}

/** Payload keys that are already shown above, or that mean nothing to a reader. */
const SKIP_FIELDS = new Set([
  "id", "kind", "to", "note", "createdAt", "decidedAt", "issueId", "issueLabel",
  "meetingType", "messages", "status", "fullName", "name", "email", "personalEmail",
  // The approval chain is drawn as steps above, with who did what and when.
  // Printing the same facts again as rows is noise.
  "decision", "approvedBy", "approvedAt", "acceptedBy", "acceptedAt",
  "sentBy", "sentAt", "zoomStatus", "zoomError", "zoomJoinUrl", "zoomMeetingId",
  "zoomPassword", "zoomRoom", "date", "timeLabel"
]);

const FIELD_LABELS = {
  fullName: "Full name",
  registrationNumber: "Registration number",
  programme: "Programme",
  department: "Department",
  faculty: "Faculty",
  level: "Level",
  gender: "Gender",
  phone: "Phone",
  email: "Email",
  description: "What they wrote",
  paymentStatus: "Payment",
  payment: "Payment",
  outcome: "Outcome",
  issueLabel: "Issue",
  meetingTypeLabel: "Meeting type",
  dateLabel: "Date",
  timeLabel: "Time",
  location: "Location",
  zoomJoinUrl: "Zoom link",
  zoomMeetingId: "Zoom meeting",
  purpose: "Purpose",
  message: "Message",
  reason: "Reason",
  visitWhen: "Preferred time to visit",
  serviceLabel: "Service"
};

/** "zoomJoinUrl" -> "Zoom join url" */
function titleise(key) {
  const spaced = String(key).replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
}

/**
 * The accept/decline card for a meeting booking.
 *
 * Three states, and it is honest about which one it is in:
 *
 *   undecided  two buttons, plus a message box and a notify tick
 *   deciding   buttons disabled with what is happening spelled out
 *   decided    the outcome, including whether Zoom really created a meeting
 *
 * The Zoom result is reported separately from the decision, because they can
 * differ: a booking can be accepted while Zoom refuses, and an officer who is
 * told "accepted" without that distinction would promise the client a link
 * that does not exist.
 */
/**
 * The booking card: the approval chain, as steps.
 *
 *   new        the director approves  →  moves to the Innovation Unit
 *   approved   the unit accepts       →  Zoom creates the meeting
 *   accepted   the unit presses Send  →  the client receives the link
 *   sent       done
 *
 * Every step is done by the person whose job it is, and the card only offers
 * the step that is actually next. A unit officer looking at a "new" request
 * sees why they cannot act yet rather than a button that would fail.
 */
function renderBookingCard(request) {
  const card = el("div", { class: "card booking-card" });
  const payload = request.payload || {};
  const isAdmin = Boolean(state.user && state.user.admin);
  const directorReviewer = isDirectorReviewer();
  const mayEdit = canEditRequest(request);

  // The same order as the Zoom card, so an officer comparing the two is not
  // translating between layouts:
  //   department + what the meeting is about
  //   time frame
  //   host
  //   meeting ID
  // The website decides the title, so the CMS card and the Zoom card cannot
  // drift apart. The department is the fallback for an older record.
  const heading = payload.title || payload.department || "Booking";

  card.append(el("h3", { text: heading }));
  // The room belongs next to the time: it is what the officer reserves.
  if (payload.venueLabel) {
    card.append(el("p", { class: "booking-venue" }, el("strong", { text: payload.venueLabel })));
  }
  card.append(
    el("p", { class: "lede" },
      el("strong", { text: payload.dateLabel || payload.date || "" }),
      el("span", { text: payload.timeLabel ? ` · ${payload.timeLabel}` : "" }),
      payload.durationLabel ? el("span", { text: ` · ${payload.durationLabel}` }) : null
    )
  );

  // A programme that runs for several days, day by day. Each day is its own
  // date, its own frame and its own Zoom room, so collapsing them into one line
  // would hide the fact that four rooms were created.
  const days = Array.isArray(payload.days) ? payload.days : [];
  if (days.length > 1) {
    const table = el("table", { class: "booking-days" });
    table.append(
      el("thead", {},
        el("tr", {},
          el("th", { text: "Day" }),
          el("th", { text: "Time" }),
          el("th", { text: "Zoom" })
        )
      )
    );
    const body = el("tbody");
    for (const day of days) {
      body.append(
        el("tr", {},
          el("td", { text: day.dateLabel || day.date }),
          el("td", { text: day.timeLabel || "" }),
          el("td", {},
            day.zoomJoinUrl
              ? el("span", {},
                  el("a", { href: day.zoomJoinUrl, target: "_blank", rel: "noopener", text: day.zoomMeetingId ? `Join · ${day.zoomMeetingId}` : "Join" }),
                  // Zoom's own start time for this room. It is the one check
                  // that shows the four rooms are on four different days.
                  day.zoomStartTime
                    ? el("span", { class: "booking-day-zoom-time", text: new Date(day.zoomStartTime).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }) })
                    : null
                )
              : el("span", { class: day.zoomError ? "is-error" : "", text: day.zoomError || "Not created yet" })
          )
        )
      );
    }
    table.append(body);
    card.append(el("p", { class: "booking-days-count", text: `${days.length} days — one Zoom room per day.` }), table);
  }

  // --- the chain, so anyone can see where this request has got to
  card.append(renderChain(request));

  // --- declined ends here
  if (request.status === "declined") {
    card.append(
      el("p", { class: "booking-note is-error" },
        el("strong", { text: "Declined. " }),
        el("span", { text: payload.decidedBy ? `${payload.decidedBy} · ${new Date(payload.decidedAt).toLocaleString("en-GB")}. ` : "" }),
        el("span", { text: `The block is free.${payload.clientNotified === true ? " The client was told." : payload.clientNotified === false ? " The client was not emailed." : ""}` })
      )
    );
    if (payload.zoomStatus === "cancellation-failed") {
      const failures = payload.zoomUncancelled && Array.isArray(payload.zoomUncancelled.failures) ? payload.zoomUncancelled.failures : [];
      card.append(el("p", { class: "booking-note is-error", text: `Zoom did not confirm cancellation${failures.length ? ` for ${failures.map((entry) => entry.id).join(", ")}` : ""}. The room is still open — cancel it by hand in Zoom.` }));
    } else if (payload.zoomStatus === "cancelled") {
      card.append(el("p", { class: "booking-note is-good", text: "Zoom confirmed cancellation." }));
    }
    return card;
  }

  // --- the Zoom result, once a meeting exists
  if (payload.zoomStatus === "created" && payload.zoomJoinUrl) {
    card.append(
      el("p", { class: "booking-note is-good", text: `Zoom meeting created${payload.zoomMeetingId ? ` (${payload.zoomMeetingId})` : ""}${payload.zoomHostEmail ? ` on ${payload.zoomHostEmail}` : ""}.` })
    );

    // The meeting lives in the schedule of the mailbox Zoom created it on. If
    // that is not the mailbox the Centre looks at, the join link still works
    // and the room appears nowhere — so say it here rather than leaving an
    // officer hunting for a meeting that "does not exist".
    if (payload.zoomHostEmail && payload.zoomExpectedHost && payload.zoomHostEmail.toLowerCase() !== payload.zoomExpectedHost.toLowerCase()) {
      card.append(
        el("p", { class: "booking-note is-error" },
          el("strong", { text: "Not in your Zoom schedule. " }),
          el("span", {
            text:
              `Zoom created this room on ${payload.zoomHostEmail}, not on ${payload.zoomExpectedHost}. ` +
              `Only ${payload.zoomHostEmail} will see it under Meetings, and only if that address holds a paid licence. ` +
              `Set ZOOM_ACCOUNT to the intended licensed mailbox before creating future meetings. To move this booking, cancel the existing room manually and arrange a replacement; do not create a duplicate.`
          })
        )
      );
    }

    card.append(
      el("p", { class: "booking-note" },
        el("span", { text: "Client link: " }),
        el("a", { href: payload.zoomJoinUrl, target: "_blank", rel: "noopener noreferrer", text: payload.zoomJoinUrl })
      )
    );
    // The host's own link. It is what actually opens the room as host, and it
    // is intentionally not the one emailed to the client.
    if (payload.zoomStartUrl) {
      card.append(
        el("p", { class: "booking-note" },
          el("span", { text: "Start as host: " }),
          el("a", { href: payload.zoomStartUrl, target: "_blank", rel: "noopener noreferrer", text: "Open the meeting as host" })
        )
      );
    }
    if (payload.zoomPassword) {
      card.append(el("p", { class: "booking-note", text: `Passcode: ${payload.zoomPassword}` }));
    }
  } else if (payload.zoomStatus === "cancellation-failed") {
    // The booking was released but Zoom would not delete the room. That link
    // still works, so it is the one thing on this card that must not be missed.
    card.append(
      el("p", {
        class: "booking-note is-error",
        text: "Released, but Zoom would not cancel the meeting. The room is still open — cancel it by hand in Zoom."
      })
    );
  } else if (["accepted", "sent"].includes(request.status) && payload.zoomStatus !== "created") {
    card.append(
      el("p", { class: "booking-note is-warn", text: payload.zoomStatus === "partial" ? "Zoom created some days, but not all. Retry the missing days before sending." : "The room is held, but Zoom did not create a meeting. There is no link to send." })
    );
    if (payload.zoomError) {
      card.append(el("p", { class: "booking-note is-error", text: `Zoom said: ${payload.zoomError}` }));
    }
  }

  if (state.bridge && state.bridge.ready === false) {
    card.append(el("p", { class: "booking-note is-warn", text: state.bridge.reason }));
    return card;
  }

  // --- the next step, for whoever may take it
  const headlineReady = Boolean(payload.zoomMeetingId && payload.zoomJoinUrl);
  const zoomReady = Array.isArray(payload.days) && payload.days.length
    ? payload.days.length === 1 && !payload.days[0].zoomMeetingId && !payload.days[0].zoomJoinUrl && headlineReady
      ? true
      : payload.days.every((day) => day.zoomMeetingId && day.zoomJoinUrl)
    : headlineReady;
  const step = {
    new: { action: "approve", owner: "director", label: "Approve & send to Innovation Unit", note: "Message for the record (the client is not emailed yet)" },
    approved: { action: "accept", owner: "unit", label: "Accept & create Zoom", note: "Message to the client — they read this when you send the link" },
    accepted: zoomReady
      ? { action: "send", owner: "unit", label: "Send link to the client", note: "Message to send with the link" }
      : { action: "accept", owner: "unit", label: "Try Zoom again", note: "Message to the client — they read this when you send the link" },
    sent: null
  }[request.status];

  if (!step) {
    card.append(el("p", { class: "booking-note is-good", text: `The link was sent to ${request.contact || "the client"} on ${payload.sentAt ? new Date(payload.sentAt).toLocaleString("en-GB") : "record"}${payload.sentBy ? ` by ${payload.sentBy}` : ""}.` }));
    return card;
  }

  // Who is looking at a step that is not theirs? Say so plainly. A director
  // reviewer may act in Innovation, but never in another unit.
  const mayAct = step.action === "approve"
    ? (isAdmin || directorReviewer) && mayEdit
    : mayEdit;
  if (!mayAct) {
    const directorBlocked = directorReviewer && request.desk !== "innovation";
    card.append(
      el("p", { class: "booking-note is-warn", text: directorBlocked
        ? "Director review is read-only outside Innovation."
        : "This request is waiting for an authorised approver. It will appear in your unit's queue once it has been approved." })
    );
    return card;
  }

  // Before the officer presses "Send link", say where the mail can actually go.
  // The site reports its live channel; guessing here is how a client waits for
  // an email nobody sent.
  if (step.action === "send" && state.mail && state.mail.reachesAnyone === false) {
    card.append(
      el("p", {
        class: "booking-note is-warn",
        text:
          `Mail can only reach ${state.mail.ownAddress || "the Center's own address"} right now (EmailJS free plan). ` +
          `A message to ${request.contact || "another address"} would be accepted and then dropped. ` +
          `Add an app password to SMTP_PASS in the site's .env to email clients anywhere.`
      })
    );
  }

  const note = el("textarea", { name: "decision-note", placeholder: step.note });
  const status = el("p", { class: "form-status", role: "status", "aria-live": "polite" });

  const primary = el("button", { class: "btn btn-primary", type: "button", text: step.label });
  const decline = el("button", { class: "btn btn-quiet", type: "button", text: request.status === "accepted" ? "Release" : "Decline" });

  async function run(action) {
    primary.disabled = true;
    decline.disabled = true;
    status.className = "form-status";
    status.textContent =
      action === "approve" ? "Approving and sending to the Innovation Unit…"
      : action === "accept" ? "Asking the website to hold the room and create the Zoom meeting…"
      : action === "send" ? "Emailing the link to the client…"
      : "Declining…";

    try {
      // Mail is for a message the Unit writes, not for every state change: a
      // plain Decline is silent, and the client is only told when the officer
      // actually typed something for them. Sending the link is always a mail.
      const notify = action === "send" || (action === "decline" && note.value.trim().length > 0);
      const result = await api(`requests/${encodeURIComponent(request.id)}/decision`, {
        method: "POST",
        body: JSON.stringify({ action, note: note.value, notify })
      });

      const parts = [];
      if (action === "approve") parts.push("Approved. The request is now in the Innovation Unit's queue.");
      if (action === "accept") {
        const zoom = result.zoom || {};
        parts.push("Accepted.");
        if (zoom.created) parts.push("Zoom created the meeting — the link is ready to send.");
        else if (zoom.configured === false) parts.push("Zoom is not configured, so no meeting was created.");
        else parts.push(`Zoom did not create the meeting: ${zoom.error || "no reason given"}`);
      }
      if (action === "send") parts.push(result.emailed ? "The link has been emailed to the client." : "The link could not be emailed.");
      if (action === "decline") parts.push(result.emailed ? "Declined, and the client was emailed." : "Declined. The client was not emailed.");

      toast(parts.join(" "), action === "accept" && result.zoom && result.zoom.created === false ? "error" : "");
      await openRequest(request.id);
      if (state.view === "requests") renderRequests();
    } catch (error) {
      status.className = "form-status is-error";
      status.textContent = error.message;
      primary.disabled = false;
      decline.disabled = false;
    }
  }

  primary.addEventListener("click", () => run(step.action));
  decline.addEventListener("click", () => {
    const releaseWarning =
      request.status === "accepted" || request.status === "sent"
        ? " The Zoom meeting will be cancelled. If you have already sent the client the link, tell them."
        : "";
    const mailHint = note.value.trim()
      ? " The note you typed will be emailed to the client."
      : " The client will not be emailed — write a note if they should be told why.";
    if (!window.confirm(`Decline this request?${releaseWarning}${mailHint}`)) return;
    run("decline");
  });

  card.append(
    el("label", {}, "Note", note),
    el("div", { class: "button-row" }, primary, decline),
    status
  );
  return card;
}

/** new → approved → accepted → sent, as four chips with the current one lit. */
function renderChain(request) {
  const order = ["new", "approved", "accepted", "sent"];
  const labels = { new: "New", approved: "Approved", accepted: "Unit accepted", sent: "Link sent" };
  const current = order.indexOf(request.status);
  const chain = el("div", { class: "chain" });
  order.forEach((state, index) => {
    const done = current > index || request.status === "sent";
    const isNow = current === index;
    chain.append(
      el("span", {
        class: `chain-step${done ? " is-done" : ""}${isNow ? " is-now" : ""}`,
        text: labels[state]
      })
    );
    if (index < order.length - 1) chain.append(el("span", { class: "chain-arrow", "aria-hidden": "true", text: "→" }));
  });
  if (request.status === "declined") {
    chain.append(el("span", { class: "chain-step is-error", text: "Declined" }));
  }
  return chain;
}

function portalWebsiteUrl() {
  const base = String(state.site || "").trim().replace(/\/+$/, "");
  return base ? `${base}/?page=website` : "/?page=website";
}

function validPortalRecipient(value) {
  const email = String(value || "").trim().toLowerCase();
  return email.length <= 160 &&
    /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(email) &&
    /^[a-z0-9._%+-]+@unn\.edu\.ng$/.test(email);
}

function mountPortalDialog(dialog) {
  document.body.append(dialog);
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  if (typeof dialog.showModal === "function") dialog.showModal();
  else dialog.setAttribute("open", "");
}

/** Close a Portal ticket without implying that an email was sent. */
function openPortalDoneDialog(request, template = {}) {
  const dialog = el("dialog", { class: "portal-message-dialog", "aria-labelledby": "portal-done-action-title" });
  const status = el("p", { class: "form-status", role: "status", "aria-live": "polite" });
  const cancel = el("button", { class: "btn btn-quiet", type: "button", text: "Cancel" });
  const confirm = el("button", { class: "btn btn-primary", type: "button", text: "Close without email" });
  const edit = el("button", { class: "btn btn-primary", type: "button", text: "Write resolution" });
  const close = () => {
    if (typeof dialog.close === "function" && dialog.open) dialog.close();
    else dialog.remove();
  };
  cancel.addEventListener("click", close);
  edit.addEventListener("click", () => {
    close();
    openPortalMessageEditor(request, "done", {
      ...template,
      label: "Resolution message",
      to: template.to || request.contact || ""
    });
  });
  dialog.addEventListener("click", (event) => { if (event.target === dialog) close(); });
  confirm.addEventListener("click", async () => {
    confirm.disabled = true;
    cancel.disabled = true;
    status.classList.remove("error");
    status.textContent = "Closing the ticket…";
    try {
      await api(`requests/${encodeURIComponent(request.id)}/portal-next-step`, {
        method: "POST",
        body: JSON.stringify({ action: "done", mode: "close" })
      });
      close();
      state.replyNotice = { id: request.id, ok: true, text: "Ticket marked Done. No email was sent." };
      toast(state.replyNotice.text);
      await openRequest(request.id);
      if (state.view === "requests") renderRequests();
      if (state.view === "dean") renderDeanDashboard();
    } catch (error) {
      status.textContent = error.message;
      status.classList.add("error");
      confirm.disabled = false;
      cancel.disabled = false;
    }
  });
  dialog.append(el("div", { class: "portal-message-editor-panel" },
    el("div", { class: "detail-head" },
      el("div", {},
        el("h2", { id: "portal-done-action-title", text: "Resolve this Portal ticket?" }),
        el("p", { class: "lede", text: "Write and send an editable resolution, or close the ticket without sending an email." })
      ),
      cancel
    ),
    status,
    el("div", { class: "button-row" }, edit, confirm, cancel)
  ));
  mountPortalDialog(dialog);
  edit.focus();
}

/**
 * Open an editable Portal message. Save draft only persists the text in the
 * CMS request. Send message is a separate, explicit delivery action.
 */
function openPortalMessageEditor(request, action, template) {
  const title = template.label || (action === "visit" ? "Visit required" : "Payment required");
  const dialog = el("dialog", { class: "portal-message-dialog", "aria-labelledby": "portal-message-title" });
  const message = el("textarea", { class: "portal-message-editor-text", rows: "10", maxlength: "4000", "aria-label": `${title} message` });
  message.value = template.message || "";
  const student = (request.payload && request.payload.student) || {};
  const initialRecipient = template.to || request.contact || student.email || "";
  const recipient = el("input", {
    type: "email",
    name: "portal-recipient",
    autocomplete: "email",
    maxlength: "200",
    value: validPortalRecipient(initialRecipient) ? initialRecipient : "",
    "aria-label": "Student UNN email address",
    placeholder: "student@unn.edu.ng"
  });
  const status = el("p", { class: "form-status", role: "status", "aria-live": "polite" });
  const save = el("button", { class: "btn btn-quiet", type: "button", text: "Save draft" });
  const send = el("button", { class: "btn btn-primary", type: "button", text: "Send message" });
  const cancel = el("button", { class: "btn btn-quiet", type: "button", text: "Cancel" });
  const close = () => {
    if (typeof dialog.close === "function" && dialog.open) dialog.close();
    else dialog.remove();
  };
  cancel.addEventListener("click", close);
  dialog.addEventListener("click", (event) => { if (event.target === dialog) close(); });

  async function run(mode) {
    const text = message.value.trim();
    const to = recipient.value.trim();
    if (!text) {
      status.textContent = mode === "draft" ? "Edit the message before saving the draft." : "Edit the message before sending it.";
      status.classList.add("error");
      message.focus();
      return;
    }
    if (to && !validPortalRecipient(to)) {
      status.textContent = "Use a valid student @unn.edu.ng address. Personal and external addresses are not accepted.";
      status.classList.add("error");
      recipient.focus();
      return;
    }
    if (mode === "send" && !to) {
      status.textContent = "Enter the student's @unn.edu.ng address, or ask them to apply through the Website Unit.";
      status.classList.add("error");
      recipient.focus();
      return;
    }
    save.disabled = true;
    send.disabled = true;
    cancel.disabled = true;
    status.classList.remove("error");
    status.textContent = mode === "draft" ? "Saving draft…" : "Sending message…";
    try {
      const result = await api(`requests/${encodeURIComponent(request.id)}/portal-next-step`, {
        method: "POST",
        body: JSON.stringify({ action, message: text, to, mode })
      });
      if (mode === "draft") {
        status.textContent = "Draft saved. No email was sent and the ticket status is unchanged.";
        status.classList.add("success");
        toast("Draft saved — not sent.");
        return;
      }
      close();
      const sent = result.emailed === true;
      const resolutionClosed = action === "done" && result.closed === true;
      state.replyNotice = {
        id: request.id,
        ok: sent || resolutionClosed,
        text: sent
          ? `${title} message sent${resolutionClosed ? " and the ticket is Done" : ""}.`
          : resolutionClosed ? "Resolution saved and the ticket is Done; no email was sent." : `${title} message saved, but no email was sent.`
      };
      toast(state.replyNotice.text, sent ? "ok" : "error");
      await openRequest(request.id);
      if (state.view === "requests") renderRequests();
      if (state.view === "dean") renderDeanDashboard();
    } catch (error) {
      status.textContent = error.message;
      status.classList.add("error");
    } finally {
      save.disabled = false;
      send.disabled = false;
      cancel.disabled = false;
    }
  }
  save.addEventListener("click", () => run("draft"));
  send.addEventListener("click", () => run("send"));

  const guidance = el("p", { class: "lede" },
    "Saving a draft does not send email or change the ticket status. Sending requires a valid student @unn.edu.ng address. If the student has none, ",
    el("a", { href: portalWebsiteUrl(), target: "_blank", rel: "noopener", text: "apply through the Website Unit’s email application" }),
    "."
  );
  dialog.append(el("div", { class: "portal-message-editor-panel" },
    el("div", { class: "detail-head" },
      el("div", {}, el("h2", { id: "portal-message-title", text: title }), el("p", { class: "lede", text: "Review and edit the complete message before choosing Save draft or Send message." })),
      cancel
    ),
    el("label", {}, "Message", message),
    el("label", {}, action === "done" ? "Student email (required to send the resolution)" : "Student email (required to send)", recipient),
    guidance,
    status,
    action === "done"
      ? el("div", { class: "button-row" }, save, send,
        el("button", { class: "btn btn-primary", type: "button", onclick: () => {
          close();
          openPortalDoneDialog(request, template);
        } }, "Close without email"),
        cancel)
      : el("div", { class: "button-row" }, save, send, cancel)
  ));
  mountPortalDialog(dialog);
  message.focus();
}

/** Portal staff next steps, available only to a Portal editor. */
function renderPortalNextStepCard(request, nextSteps) {
  if (!canManagePortal() || !isPortalTicket(request)) return null;
  const card = el("div", { class: "card portal-next-steps" });
  card.append(
    el("h3", { text: "Portal next steps" }),
    el("p", { class: "lede", text: "Visit and Payment are editable staff drafts. Save draft does not send email or change status; Send message is separate. Payment required is only a message, not a charge or a receipt." })
  );

  const actions = el("div", { class: "next-step-actions" });
  for (const action of ["visit", "payment", "done"]) {
    const template = nextSteps && nextSteps[action];
    if (!template) continue;
    const button = el("button", {
      class: action === "done" ? "btn btn-primary" : action === "payment" ? "btn btn-quiet" : "btn btn-primary",
      type: "button",
      text: template.label
    });
    button.addEventListener("click", () => action === "done"
      ? openPortalDoneDialog(request, template)
      : openPortalMessageEditor(request, action, template));
    actions.append(button);
  }
  card.append(actions);
  return card;
}

/**
 * Write back to the person who submitted a request.
 *
 * Some units fix the problem first and then say so (Metrics, Hardware); others
 * have nothing to fix and simply answer (Customer Service, Website, where the
 * answer carries the new mailbox's address and password). Both are the same
 * action from here: type it, send it, and the record keeps a copy.
 */
function renderReplyCard(request) {
  const message = el("textarea", {
    name: "reply",
    rows: "5",
    placeholder: "Write your reply. It is emailed to the person who submitted this request."
  });
  const portalStudent = request.kind === "portal-registration";
  const initialContact = String(request.contact || "").trim();
  const hasAddress = portalStudent ? validPortalRecipient(initialContact) : Boolean(initialContact.includes("@"));
  const to = hasAddress ? initialContact : "the person who submitted this request";
  const student = (request.payload && request.payload.student) || {};
  const phone = student.phone ? String(student.phone).trim() : (request.payload && request.payload.phone ? String(request.payload.phone).trim() : "");
  const phoneLine = !hasAddress && phone
    ? el("p", { class: "lede" },
        el("strong", { text: portalStudent ? "No verified UNN email on this record. " : "No email on this record. " }),
        el("span", { text: portalStudent
          ? `The number on it is ${phone}. A student without a university email should apply through the Website Unit.`
          : `The number on it is ${phone}. You can ring or text that number with the outcome.` })
      )
    : null;
  const status = el("p", { class: "form-status", role: "status", "aria-live": "polite" });
  const button = el("button", { class: "btn btn-primary", type: "button", text: "Send reply" });

  // Portal registration replies use the same strict UNN rule as next-step
  // messages. An old personal address is never silently reused.
  let addressField = null;
  if (!hasAddress) {
    addressField = el("input", {
      name: "replyTo",
      type: "email",
      placeholder: portalStudent ? "student@unn.edu.ng" : "Where should this go?",
      autocomplete: "off",
      value: ""
    });
  }

  if (state.replyNotice && state.replyNotice.id === request.id) {
    status.textContent = state.replyNotice.text;
    status.classList.add(state.replyNotice.ok ? "success" : "error");
  }

  button.addEventListener("click", async () => {
    const text = message.value.trim();
    status.className = "form-status";
    if (!text) {
      status.textContent = "Write a reply first.";
      status.classList.add("error");
      return;
    }
    const typedTo = addressField ? addressField.value.trim() : initialContact;
    if (portalStudent && !validPortalRecipient(typedTo)) {
      status.textContent = "Enter a valid student @unn.edu.ng address. Personal and external addresses are not accepted; apply through the Website Unit if needed.";
      status.classList.add("error");
      if (addressField) addressField.focus();
      return;
    }
    if (!portalStudent && addressField && !typedTo) {
      status.textContent = "Type the address this reply should go to.";
      status.classList.add("error");
      addressField.focus();
      return;
    }
    button.disabled = true;
    button.textContent = "Sending…";
    try {
      const result = await api(`requests/${encodeURIComponent(request.id)}/reply`, {
        method: "POST",
        body: JSON.stringify({ message: text, ...(typedTo ? { to: typedTo } : {}) })
      });
      state.replyNotice = result.emailed
        ? { id: request.id, ok: true, text: `Sent to ${typedTo || to}.` }
        : {
            id: request.id,
            ok: false,
            text: "Saved on the request, but the email could not be sent. Check the mail settings, then try again."
          };
      button.textContent = "Send reply";
      await openRequest(request.id);
      if (state.view === "requests") renderRequests();
    } catch (error) {
      button.disabled = false;
      button.textContent = "Send reply";
      status.textContent = error.message;
      status.classList.add("error");
    }
  });

  const portalGuidance = portalStudent
    ? el("p", { class: "lede" },
        "Portal replies require a valid @unn.edu.ng address. If the student has none, ",
        el("a", { href: portalWebsiteUrl(), target: "_blank", rel: "noopener", text: "use the Website Unit’s email application" }),
        "."
      )
    : null;
  return el("div", { class: "card" },
    el("h3", { text: "Reply to the person" }),
    phoneLine,
    portalGuidance,
    el("p", {
      class: "lede",
      text: hasAddress
        ? `This goes to ${to} as an email from the Centre. The request keeps a copy of what you wrote.`
        : portalStudent
          ? "Enter the student's verified university address before sending. The address is remembered on the request."
          : "This request has no address on it. Type the address the reply should go to; it is remembered on the request."
    }),
    addressField ? el("label", {}, "Send to", addressField) : null,
    el("label", {}, "Message", message),
    status,
    button
  );
}

function closeDetail() {
  const overlay = $(".detail");
  if (!overlay) return;
  overlay.remove();
  state.detailId = null;
  if (overlay.returnFocus && overlay.returnFocus.isConnected) overlay.returnFocus.focus({ preventScroll: true });
}

function detailOverlay(panel, origin) {
  const overlay = el("div", { class: "detail", role: "dialog", "aria-modal": "true", "aria-label": "Request details" });
  overlay.returnFocus = origin;
  overlay.append(panel);
  overlay.addEventListener("click", (event) => { if (event.target === overlay) closeDetail(); });
  return overlay;
}

document.addEventListener("keydown", (event) => {
  const overlay = $(".detail");
  if (!overlay) return;
  if (event.key === "Escape") { event.preventDefault(); closeDetail(); return; }
  if (event.key !== "Tab") return;
  const focusable = [...overlay.querySelectorAll('button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex="0"]')].filter((node) => !node.hidden && node.getClientRects().length);
  if (!focusable.length) return;
  const first = focusable[0], last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
});

async function openRequest(id) {
  const existing = $(".detail");
  const origin = existing && existing.returnFocus ? existing.returnFocus : document.activeElement;
  if (existing) existing.remove();
  state.detailId = id;

  const loadingPanel = el("div", { class: "detail-panel", "aria-busy": "true" });
  const loadingClose = el("button", { class: "btn btn-quiet btn-small", type: "button", text: "Close", onclick: closeDetail });
  loadingPanel.append(el("div", { class: "detail-head" }, el("div", {}, el("h2", { text: "Loading request…" })), loadingClose), skeleton("detail"));
  const loadingOverlay = detailOverlay(loadingPanel, origin);
  loadingOverlay.append(el("p", { class: "visually-hidden", role: "status", "aria-live": "polite", text: "Loading request…" }));
  document.body.append(loadingOverlay);
  loadingClose.focus({ preventScroll: true });

  let data;
  try { data = await api(`requests/${encodeURIComponent(id)}`); } catch (error) {
    if (state.detailId !== id || !loadingOverlay.isConnected) return;
    loadingPanel.setAttribute("aria-busy", "false");
    loadingPanel.querySelector("[data-loading-skeleton]")?.remove();
    loadingPanel.querySelector("h2").textContent = "Request unavailable";
    const announcement = loadingOverlay.querySelector('[role="status"]');
    if (announcement) announcement.textContent = "Request unavailable.";
    loadingPanel.append(el("div", { class: "card skeleton-error" }, el("p", { class: "lede", text: error.message }), el("button", { class: "btn btn-quiet btn-small", type: "button", text: "Try again", onclick: () => openRequest(id) })));
    return;
  }
  if (state.detailId !== id || !loadingOverlay.isConnected) return;
  const restoreCloseFocus = loadingPanel.contains(document.activeElement);
  loadingOverlay.remove();
  const request = data.request;

  const panel = el("div", { class: "detail-panel" });
  panel.append(
    el("div", { class: "detail-head" },
      el("div", {},
        el("h2", { text: request.title }),
        el("p", { class: "lede", text: `${request.id} · ${request.desk}` })
      ),
      el("button", {
        class: "btn btn-quiet btn-small",
        type: "button",
        text: "Close",
        onclick: closeDetail
      })
    )
  );

  const fields = el("dl", { class: "fields" });
  const push = (label, value) => {
    if (value === undefined || value === null || value === "") return;
    fields.append(el("div", { class: "field" },
      el("dt", { text: label }),
      el("dd", { text: String(value) })
    ));
  };
  push("Person", request.who);
  push("Contact", request.contact);
  push("Status", request.status);
  push("Submitted", new Date(request.createdAt).toLocaleString("en-GB"));
  push("Updated", new Date(request.updatedAt).toLocaleString("en-GB"));

  // Every remaining field of the payload, so nothing is hidden from staff.
  // Field names are spelled out; empty lists and the ids already shown at the
  // top are left out rather than printed as noise.
  for (const [key, value] of Object.entries(request.payload || {})) {
    if (SKIP_FIELDS.has(key)) continue;
    if (key === "student" && value && typeof value === "object") {
      for (const [inner, innerValue] of Object.entries(value)) push(FIELD_LABELS[inner] ? `Student ${FIELD_LABELS[inner].toLowerCase()}` : titleise(inner), innerValue);
      continue;
    }
    if (value === null || value === undefined || value === "") continue;
    if (Array.isArray(value) && !value.length) continue;
    if (typeof value === "object" && !Array.isArray(value) && !Object.keys(value).length) continue;
    // Some forms copy the purpose into the description when no notes were
    // written. Showing it twice tells the reader nothing.
    if (key === "description" && value === request.payload.purpose) continue;
    // "09:00" and "9am – 1pm" are the same fact in two shapes; one is enough.
    if (key === "time" && request.payload.timeLabel) continue;
    if (key === "meetingType" && request.payload.meetingTypeLabel) continue;
    // A raw ISO timestamp tells a reader nothing; show a readable time.
    const shown =
      /At$/.test(key) && typeof value === "string" && !Number.isNaN(Date.parse(value))
        ? new Date(value).toLocaleString("en-GB")
        : typeof value === "object"
          ? JSON.stringify(value)
          : value;
    push(FIELD_LABELS[key] || titleise(key), shown);
  }
  panel.append(fields);

  // A booking is decided, not merely re-labelled: accepting creates the Zoom
  // meeting and emails the client. That card goes above the status menu, and
  // the status menu hides the two states only the website can produce.
  const booking = request.kind === "meeting-booking";
  if (booking) panel.append(renderBookingCard(request));

  // The server enforces the same unit-level rule on every mutation route.
  // Director reviewers can edit Innovation only; all other units are read-only.
  const readOnly = !canEditRequest(request);
  if (!readOnly) {
  const statusSelect = el("select", { name: "status" });
  // A booking's state IS the decision. new → approved → accepted → sent is
  // driven by the booking card above, because each step creates a Zoom meeting
  // or emails the client; the status menu is only for the review states of a
  // non-booking. So for a booking the menu is disabled and names the real
  // state, rather than offering a value that the server now refuses.
  const BOOKING_STATE_LABELS = {
    new: "new — waiting for approval",
    approved: "approved — waiting for the Innovation Unit",
    accepted: "accepted — Zoom link ready, not sent",
    sent: "sent — client has the link",
    declined: "declined"
  };
  if (booking) {
    statusSelect.append(
      el("option", {
        value: request.status,
        text: BOOKING_STATE_LABELS[request.status] || request.status
      })
    );
    statusSelect.disabled = true;
    statusSelect.dataset.locked = "booking";
  } else {
    for (const status of ["new", "in-progress", "closed"]) {
      const option = el("option", { value: status, text: status });
      if (request.status === status) option.selected = true;
      statusSelect.append(option);
    }
    // A request whose state is not one of those three (an older record, or a
    // decision mirrored from the website) still has to show its real state
    // instead of silently starting on "new".
    if (!["new", "in-progress", "closed"].includes(request.status)) {
      statusSelect.append(el("option", { value: request.status, text: request.status }));
      statusSelect.value = request.status;
    }
  }

  const note = el("textarea", { name: "note", placeholder: "Internal note — not sent to anyone." });
  note.value = request.note || "";

  const saveButton = el("button", { class: "btn btn-primary", type: "button", text: "Save changes" });
  saveButton.addEventListener("click", async () => {
    saveButton.disabled = true;
    try {
      const body = { note: note.value };
      // Only send a status the officer can actually choose.
      if (!booking) body.status = statusSelect.value;
      await api(`requests/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: JSON.stringify(body)
      });
      toast("Saved.");
      await openRequest(id);
      if (state.view === "requests") renderRequests();
    } catch (error) {
      toast(error.message, "error");
    } finally {
      saveButton.disabled = false;
    }
  });

  panel.append(
    el("div", { class: "card" },
      el("label", {}, "Status", statusSelect),
      booking
        ? el("p", {
            class: "lede",
            text: "This booking's status is set by its decision card above, so that Zoom and the client's email always match the record."
          })
        : null,
      el("label", {}, "Internal note", note),
      saveButton
    )
  );

  // The reply panel: the only way a unit's words reach the person who wrote in.
  // It is a plain message box on purpose — the officer writes the answer they
  // would have written in an email, and the site sends it to the address on the
  // request. Nothing else to configure, no second mailbox.
  if (isPortalTicket(request)) {
    const nextSteps = renderPortalNextStepCard(request, data.nextSteps);
    if (nextSteps) panel.append(nextSteps);
  }
  // Portal tickets use the three editable next-step dialogs above. Do not offer
  // a second, immediate reply path around that review flow.
  if (request.kind !== "meeting-booking" && request.kind !== "portal-ticket") panel.append(renderReplyCard(request));
  } else {
    const portalReport = isPortalTicket(request);
    panel.append(el("div", { class: "card read-only-banner" },
      el("h3", { text: portalReport ? "Read-only Portal report" : "Read-only unit request" }),
      el("p", { class: "lede", text: portalReport
        ? "Dean/HOD/director visibility only. Portal staff manage status, replies, Visit required and Payment required actions."
        : "Director visibility only outside Innovation. The request, staff responses, and history are visible, but this unit cannot be edited." })
    ));
  }

  const timeline = el("div", { class: "timeline" }, el("h3", { text: "History" }));
  if (!data.events.length) {
    timeline.append(el("p", { class: "lede", text: "No history yet." }));
  } else {
    for (const event of data.events.slice().reverse()) {
      timeline.append(
        el("div", { class: "timeline-item" },
          el("time", { text: new Date(event.at).toLocaleString("en-GB") }),
          el("span", { text: `${event.kind} — ${event.detail} (${event.author})` })
        )
      );
    }
  }
  panel.append(timeline);

  const overlay = detailOverlay(panel, origin);
  document.body.append(overlay);
  if (restoreCloseFocus) panel.querySelector("button")?.focus({ preventScroll: true });
}

/* --- Content -------------------------------------------------------------- */

const PAGE_LABELS = { home: "Home page", training: "Training page", global: "Site-wide" };

async function renderContent() {
  const view = $("#view-content");
  const token = beginSkeleton(view, "content");
  let data;
  try { data = await api("content"); } catch (error) {
    skeletonError(view, token, error.message, renderContent);
    return;
  }
  if (!endSkeleton(view, token)) return;
  state.content = data.blocks;

  const groups = new Map();
  for (const block of data.blocks) {
    if (!groups.has(block.page)) groups.set(block.page, []);
    groups.get(block.page).push(block);
  }

  for (const [page, blocks] of [...groups.entries()].sort()) {
    const group = el("div", { class: "page-group" },
      el("h2", { text: PAGE_LABELS[page] || page })
    );
    for (const block of blocks) group.append(renderBlock(block));
    view.append(group);
  }

  if (!data.blocks.length) {
    view.append(el("div", { class: "empty", text: "No content blocks yet." }));
  }
}

/** Blocks the server generates from other data: shown, but not editable. */
const DERIVED_KEYS = new Set(["training.caption"]);

function renderBlock(block) {
  const card = el("div", { class: "block" });
  const status = el("p", { class: "form-status" });

  if (DERIVED_KEYS.has(block.key)) {
    card.append(
      el("div", { class: "card-head" },
        el("div", {},
          el("h3", { text: block.label }),
          el("p", { class: "lede", text: block.hint || "Built automatically from other content." }),
          el("span", { class: "block-key", text: block.key })
        ),
        el("span", { class: "badge badge-muted", text: "Automatic" })
      ),
      el("p", { class: "lede", text: block.value })
    );
    return card;
  }

  const field = block.kind === "textarea" || block.kind === "richtext"
    ? el("textarea", { name: "value" })
    : el("input", { name: "value", type: "text" });
  field.value = block.value;

  const save = el("button", { class: "btn btn-primary btn-small", type: "button", text: "Save" });
  save.addEventListener("click", async () => {
    save.disabled = true;
    try {
      await api(`content/${encodeURIComponent(block.key)}`, {
        method: "PUT",
        body: JSON.stringify({ value: field.value })
      });
      block.value = field.value;
      setSaveState(`Saved “${block.label}”.`);
    } catch (error) {
      status.textContent = error.message;
      status.className = "form-status is-error";
    } finally {
      save.disabled = false;
    }
  });

  const publish = el("button", {
    class: `btn btn-quiet btn-small`,
    type: "button",
    text: block.published ? "Published" : "Hidden",
    onclick: async () => {
      try {
        await api(`content/${encodeURIComponent(block.key)}`, {
          method: "PUT",
          body: JSON.stringify({ published: !block.published })
        });
        block.published = !block.published;
        publish.textContent = block.published ? "Published" : "Hidden";
        toast(block.published ? "Published." : "Hidden from the site.");
      } catch (error) {
        toast(error.message, "error");
      }
    }
  });

  card.append(
    el("div", { class: "block-head" },
      el("div", {},
        el("h3", { text: block.label }),
        block.hint ? el("p", { class: "lede", text: block.hint }) : null,
        el("span", { class: "block-key", text: block.key })
      ),
      el("div", { class: "block-actions" }, publish, save)
    ),
    field,
    status
  );
  return card;
}

/* --- Staff accounts ------------------------------------------------------ */

/**
 * Who can sign in, and which unit each person answers for. Admin only — the
 * server refuses these routes to anyone else, so this view simply never
 * appears for a unit officer.
 */
async function renderAccounts() {
  const view = $("#view-accounts");
  const token = beginSkeleton(view, "accounts");
  let data, units;
  try {
    [data, units] = await Promise.all([api("accounts"), api("units").catch(() => ({ units: [] }))]);
  } catch (error) {
    skeletonError(view, token, error.message, renderAccounts);
    return;
  }
  if (!endSkeleton(view, token)) return;

  view.append(renderNewAccountCard(units.units));

  const list = el("div", { class: "card" }, el("h2", { text: "Accounts" }));
  if (!data.accounts.length) {
    list.append(el("p", { class: "lede", text: "No accounts yet." }));
  }

  for (const account of data.accounts) {
    list.append(renderAccountRow(account, units.units));
  }
  view.append(list);
}

function renderNewAccountCard(units) {
  const card = el("div", { class: "card" }, el("h2", { text: "Add a staff account" }));
  const status = el("p", { class: "form-status" });

  const name = el("input", { type: "text", placeholder: "Ada Nwankwo" });
  const email = el("input", { type: "email", placeholder: "ada.nwankwo@unn.edu.ng" });
  const passwordInput = passwordField({ placeholder: "At least 10 characters", autocomplete: "new-password" });
  const password = passwordInput.input;

  const desk = el("select", {});
  desk.append(el("option", { value: "", text: "Choose a unit" }));
  for (const unit of units) desk.append(el("option", { value: unit.id, text: unit.name }));

  const reviewer = el("select", { "aria-label": "Read-only reviewer role" });
  reviewer.id = "new-reviewer-role";
  reviewer.append(el("option", { value: "", text: "Unit officer (not a reviewer)" }));
  reviewer.append(el("option", { value: "dean", text: "Dean — read-only Portal review" }));
  reviewer.append(el("option", { value: "hod", text: "HOD — read-only Portal review" }));
    reviewer.append(el("option", { value: "director", text: "Director — all units; read-only except Innovation" }));

  // Keep the original administrator checkbox, but make the two role choices
  // mutually exclusive so an account cannot accidentally be both full admin
  // and a read-only reviewer.
  const admin = el("input", { type: "checkbox" });
  admin.id = "new-admin";
  const syncRoleControls = () => {
    if (admin.checked) reviewer.value = "";
    reviewer.disabled = admin.checked;
    desk.disabled = admin.checked || Boolean(reviewer.value);
    if (reviewer.value) admin.checked = false;
  };
  admin.addEventListener("change", syncRoleControls);
  reviewer.addEventListener("change", syncRoleControls);

  const save = el("button", { class: "btn btn-primary btn-small", type: "button", text: "Create account" });
  save.addEventListener("click", async () => {
    status.textContent = "";
    status.className = "form-status";
    const isAdmin = admin.checked;
    const role = isAdmin ? "admin" : reviewer.value || "editor";
    if (role === "editor" && !desk.value) {
      status.textContent = "Choose the unit this person works for, or choose a read-only reviewer role.";
      status.className = "form-status is-error";
      return;
    }
    save.disabled = true;
    try {
      await api("accounts", {
        method: "POST",
        body: JSON.stringify({
          name: name.value,
          email: email.value,
          password: password.value,
          role,
          admin: isAdmin,
          desk: role === "admin" || role === "director" ? null : ["dean", "hod"].includes(role) ? "portal" : desk.value
        })
      });
      toast("Account created. Give them the password separately.");
      renderAccounts();
    } catch (error) {
      status.textContent = error.message;
      status.className = "form-status is-error";
      save.disabled = false;
    }
  });

  card.append(
    el("p", { class: "lede", text: "Unit officers manage their own queue. Dean/HOD reviewers are Portal-only; the director reviewer can inspect all units but is read-only outside Innovation." }),
    el("div", { class: "grid-2" },
      el("label", {}, "Full name", name),
      el("label", {}, "Email", email)
    ),
    el("div", { class: "grid-2" },
      el("label", {}, "Unit", desk),
      el("label", { for: password.id }, "First password", passwordInput.wrapper)
    ),
    el("label", {}, "Read-only reviewer (optional)", reviewer),
    el("label", { class: "check-row" },
      admin, el("span", { text: " Administrator — full access; Portal reports remain read-only" })
    ),
    status,
    save
  );
  return card;
}

function renderAccountRow(account, units) {
  const row = el("div", { class: "account-row" });
  const unitName = account.role === "admin"
    ? "All units"
    : account.role === "director"
      ? "All units · read-only except Innovation"
      : ["dean", "hod"].includes(account.role)
        ? `${titleCase(account.role)} · read-only Portal`
        : (units.find((unit) => unit.id === account.desk) || {}).name || account.desk || "No unit";

  const left = el("div", {},
    el("p", { class: "request-title", text: account.name || account.email }),
    el("p", { class: "request-meta" },
      el("span", { text: account.email }),
      el("span", { text: unitName }),
      el("span", { text: account.active ? "active" : "disabled" })
    )
  );

  const actions = el("div", { class: "block-actions" });

  // A prompt() dialog cannot show an eye, so the new password is typed into a
  // real field on the page — masked, with the same reveal button.
  const reset = el("button", { class: "btn btn-quiet btn-small", type: "button", text: "New password" });
  reset.addEventListener("click", async () => {
    if (row.querySelector(".reset-form")) return;

    const field = passwordField({ placeholder: "New password", autocomplete: "new-password" });
    const save = el("button", { class: "btn btn-primary btn-small", type: "button", text: "Save password" });
    const cancel = el("button", { class: "btn btn-quiet btn-small", type: "button", text: "Cancel" });
    const note = el("p", { class: "form-status" });

    const form = el("div", { class: "reset-form" },
      el("p", { class: "lede", text: `A new password for ${account.email}. Tell them directly — it is never shown again.` }),
      field.wrapper,
      note,
      el("div", { class: "block-actions" }, save, cancel)
    );

    cancel.addEventListener("click", () => form.remove());
    save.addEventListener("click", async () => {
      const value = field.input.value;
      if (value.length < 10) {
        note.textContent = "Use at least 10 characters.";
        note.className = "form-status is-error";
        return;
      }
      save.disabled = true;
      try {
        await api(`accounts/${account.id}`, { method: "PATCH", body: JSON.stringify({ password: value }) });
        toast("Password changed. Give it to them directly.");
        form.remove();
      } catch (error) {
        note.textContent = error.message;
        note.className = "form-status is-error";
        save.disabled = false;
      }
    });

    row.append(form);
    field.input.focus();
  });
  actions.append(reset);

  const toggle = el("button", {
    class: "btn btn-quiet btn-small",
    type: "button",
    text: account.active ? "Disable" : "Enable"
  });
  toggle.addEventListener("click", async () => {
    try {
      await api(`accounts/${account.id}`, { method: "PATCH", body: JSON.stringify({ active: !account.active }) });
      renderAccounts();
    } catch (error) {
      toast(error.message, "error");
    }
  });
  actions.append(toggle);

  row.append(left, actions);
  return row;
}

/* --- Units and courses ---------------------------------------------------- */

async function renderCollections(which) {
  const view = which === "units" ? $("#view-units") : $("#view-courses");
  const token = beginSkeleton(view, which);
  let data;
  try { data = await api("collections"); } catch (error) {
    skeletonError(view, token, error.message, () => renderCollections(which));
    return;
  }
  if (!endSkeleton(view, token)) return;
  state.collections = data;

  if (which === "units") {
    for (const unit of data.units) view.append(renderUnit(unit));
  } else {
    for (const course of data.courses) view.append(renderCourse(course));
  }
}

function renderUnit(unit) {
  const card = el("div", { class: "card" });
  const name = el("input", { type: "text" });
  name.value = unit.name;
  const tagline = el("input", { type: "text" });
  tagline.value = unit.tagline;

  const save = el("button", { class: "btn btn-primary btn-small", type: "button", text: "Save" });
  save.addEventListener("click", async () => {
    save.disabled = true;
    try {
      await api(`units/${encodeURIComponent(unit.id)}`, {
        method: "PUT",
        body: JSON.stringify({ ...unit, name: name.value, tagline: tagline.value })
      });
      setSaveState(`Saved ${name.value}.`);
    } catch (error) {
      toast(error.message, "error");
    } finally {
      save.disabled = false;
    }
  });

  card.append(
    el("div", { class: "card-head" },
      el("div", {}, el("h2", { text: unit.name }), el("span", { class: "block-key", text: unit.id })),
      save
    ),
    el("label", {}, "Name", name),
    el("label", {}, "Tagline", tagline)
  );
  return card;
}

function renderCourse(course) {
  const card = el("div", { class: "card" });
  const name = el("input", { type: "text" });
  name.value = course.name;
  const fee = el("input", { type: "number", min: "0", step: "100" });
  fee.value = course.fee;
  const duration = el("input", { type: "text" });
  duration.value = course.duration;

  const save = el("button", { class: "btn btn-primary btn-small", type: "button", text: "Save" });
  save.addEventListener("click", async () => {
    save.disabled = true;
    try {
      await api(`courses/${encodeURIComponent(course.id)}`, {
        method: "PUT",
        body: JSON.stringify({ ...course, name: name.value, fee: Number(fee.value), duration: duration.value })
      });
      setSaveState(`Saved ${name.value}.`);
    } catch (error) {
      toast(error.message, "error");
    } finally {
      save.disabled = false;
    }
  });

  card.append(
    el("div", { class: "card-head" },
      el("div", {}, el("h2", { text: course.name }), el("span", { class: "block-key", text: course.id })),
      save
    ),
    el("div", { class: "grid-2" },
      el("label", {}, "Course name", name),
      el("label", {}, "Fee (₦)", fee)
    ),
    el("label", {}, "Duration", duration)
  );
  return card;
}

/* --- Boot ----------------------------------------------------------------- */

(async function boot() {
  // A reset link lands on /?reset=<token>. That has to win: the person holding
  // the link is locked out, so showing them a sign-in box would hide the thing
  // they clicked for.
  const resetToken = resetTokenFromAddress();
  if (resetToken) {
    await openReset(resetToken);
    return;
  }

  // ?view=forgot is what the anchor's href says. Honour it before anything
  // else, so the screen can open even if the session call is slow.
  let askedView = "";
  try {
    askedView = (location.search.match(/[?&]view=([a-z]+)/) || [])[1] || "";
  } catch { /* fine */ }

  try {
    const session = await api("session");

    // Remember whether booking decisions are wired up, so the booking card can
    // say why instead of offering a button that would fail.
    if (session.bridge) state.bridge = session.bridge;
    if (session.site) state.site = session.site;
    // And whether a "Send link" can actually reach the client's address.
    if (session.mail) state.mail = session.mail;

    // Link out to the public site, which runs as its own application.
    const siteLink = document.getElementById("site-link");
    if (siteLink && session.site) siteLink.href = session.site;

    if (session.signedIn) {
      showApp(session.user);
      if (session.database && session.database.ok === false) {
        toast("The database is not answering. Changes cannot be saved right now.", "error");
      }
      return;
    }
    // Do not offer a password box that cannot possibly work.
    showSignin(session.database && session.database.ok === false ? session.database.reason : "");
  } catch {
    showSignin("The CMS could not reach its server.");
  }

  // The address decides the card, and it is applied LAST.
  //
  // `showSignin` hides every card but the sign-in one, which is right for a
  // session that has ended — but it also ran over `?view=forgot` and put the
  // sign-in card back on top of the screen the link asked for. Signing in and
  // landing on the right card are two separate decisions; this is the second.
  if (askedView === "forgot") {
    showForgetScreen();
  } else if (askedView === "register") {
    showCard("register");
    loadOffices();
  }
})();
