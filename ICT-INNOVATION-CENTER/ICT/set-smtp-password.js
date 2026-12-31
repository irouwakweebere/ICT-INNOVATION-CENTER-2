#!/usr/bin/env node
/**
 * Put the mail password into .env, safely.
 *
 *   node set-smtp-password.js "abcd efgh ijkl mnop"
 *   node set-smtp-password.js            (asks, and does not echo)
 *
 * Why this exists: the app password is a credential. Pasting it into a chat, a
 * ticket or a screenshot leaks it. This writes it straight into .env, keeps
 * every other line untouched, and prints what changed without ever printing the
 * password itself.
 *
 * Google app passwords are 16 letters, shown in four groups of four. Spaces are
 * stripped, because Google shows them and the protocol does not want them.
 */
const fs = require("fs");
const path = require("path");
const readline = require("readline");

const ENV_PATH = path.join(__dirname, ".env");

function fail(message) {
  console.error(`\n  ✗ ${message}\n`);
  process.exit(1);
}

function readEnvText() {
  try {
    return fs.readFileSync(ENV_PATH, "utf8");
  } catch {
    return fail(`Could not read ${ENV_PATH}. Run this from the ICT folder.`);
  }
}

/** Replace KEY="value" in place, or add the line when the key is absent. */
function withValue(text, key, value) {
  const line = `${key}="${value}"`;
  const pattern = new RegExp(`^${key}\\s*=.*$`, "m");
  if (pattern.test(text)) return text.replace(pattern, line);
  return `${text.replace(/\s*$/, "")}\n${line}\n`;
}

function askHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    // Mask the typing, so the password never appears on screen or in scrollback.
    const onData = (char) => {
      const text = char.toString();
      if (text === "\n" || text === "\r" || text === "\u0004") {
        process.stdin.removeListener("data", onData);
      } else {
        readline.clearLine(process.stdout, 0);
        readline.cursorTo(process.stdout, 0);
        process.stdout.write(question);
      }
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write("\n");
      resolve(answer);
    });
    process.stdin.on("data", onData);
  });
}

(async () => {
  console.log("\nICT Innovation Center — mail password\n");

  let raw = process.argv[2];
  if (!raw) {
    raw = await askHidden("  Paste the 16-character Google app password: ");
  }

  const cleaned = String(raw || "").replace(/\s+/g, "").trim();

  if (!cleaned) fail("Nothing was given, so nothing was changed.");
  if (cleaned.length !== 16) {
    // A Google app password is always 16 characters. Anything else is almost
    // certainly the account's own password, which Google will refuse.
    fail(
      `That is ${cleaned.length} characters. A Google app password is exactly 16.\n` +
        "  An ordinary account password will not work here — Google refuses it with\n" +
        '  "535 5.7.8 Username and Password not accepted". Create an app password at\n' +
        "  Google Account → Security → 2-Step Verification → App passwords."
    );
  }
  if (!/^[a-zA-Z]+$/.test(cleaned)) {
    console.warn("  ! That contains characters other than letters; app passwords are letters only. Writing it anyway.");
  }

  const before = readEnvText();
  let after = withValue(before, "SMTP_PASS", cleaned);
  // SMTP is the point of this password: make sure the mode will use it.
  after = withValue(after, "EMAIL_MODE", "auto");

  // Keep the file private to the account that runs the site.
  fs.writeFileSync(ENV_PATH, after, { mode: 0o600 });

  console.log("  ✓ SMTP_PASS written to .env (not shown, on purpose)");
  console.log("  ✓ EMAIL_MODE set to auto, so SMTP is used as soon as it works");
  console.log("\n  Next:\n");
  console.log("    1. Restart the website so it reads the new value.");
  console.log("    2. Prove it reaches an outside address:\n");
  console.log("         node check-setup.js you@gmail.com\n");
  console.log("       Open that inbox. 'OK  SMTP: sent' means clients can now be reached.");
  console.log("    3. In the CMS, the amber 'mail can only reach…' warning disappears.\n");
})();
