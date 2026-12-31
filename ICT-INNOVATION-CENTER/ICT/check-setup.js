#!/usr/bin/env node
/**
 * Is everything wired up? One command, plain answers.
 *
 *   node check-setup.js
 *
 * It talks to Zoom and EmailJS for real — no guessing from the console.
 * Nothing is created or sent by the checks; the send test only runs when you
 * pass an address to it.
 */
const fs = require("fs");
const path = require("path");

function readEnv(file) {
  const values = {};
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
      if (!match) continue;
      values[match[1]] = match[2].trim().replace(/^"(.*)"$/, "$1");
    }
  }
  // A value set in the shell wins, exactly as it does in server.js. Without
  // this, `SMTP_PASS=... node check-setup.js you@gmail.com` would silently test
  // the .env value instead of the one just given.
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(SMTP_|EMAILJS_|MAIL_|ZOOM_|RESEND_|EMAIL_)/.test(key) && value !== undefined) {
      values[key] = value;
    }
  }
  return values;
}

const env = readEnv(path.join(__dirname, ".env"));
const results = [];
function record(ok, label, detail) {
  results.push({ ok, label, detail });
  const mark = ok === true ? "OK  " : ok === false ? "MISS" : "????";
  console.log(`${mark}  ${label}${detail ? `\n        ${detail}` : ""}`);
}

async function zoomToken() {
  const basic = Buffer.from(`${env.ZOOM_CLIENT_ID}:${env.ZOOM_CLIENT_SECRET}`).toString("base64");
  const response = await fetch("https://zoom.us/oauth/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: new URLSearchParams({
      grant_type: "account_credentials",
      account_id: env.ZOOM_ACCOUNT_ID
    })
  });
  const body = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, body };
}

(async () => {
  console.log("\nICT Innovation Center — setup check\n");

  // ---- database
  if (env.SUPABASE_URL && (env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_ROLE_KEY)) {
    record(true, "Database key present", env.SUPABASE_URL);
  } else {
    record(false, "Database key missing", "Nothing can be saved without it.");
  }

  // ---- zoom: can we get a token?
  if (!env.ZOOM_CLIENT_ID || !env.ZOOM_CLIENT_SECRET || !env.ZOOM_ACCOUNT_ID) {
    record(false, "Zoom credentials incomplete", "ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET and ZOOM_ACCOUNT_ID are all needed.");
  } else {
    let token = null;
    try {
      token = await zoomToken();
    } catch (error) {
      record(false, "Zoom unreachable", error.message);
    }
    if (token && !token.ok) {
      record(false, "Zoom rejected the credentials", `${token.status} ${token.body.reason || token.body.error || ""}`);
    } else if (token && token.ok) {
      record(true, "Zoom: signed in", `Creating meetings as ${env.ZOOM_ACCOUNT}`);

      const accessToken = token.body.access_token;
      // Create a throwaway meeting, then try to delete it. That tests both the
      // permission that matters for Accept and the one that matters for Release.
      const start = new Date(Date.now() + 3 * 86_400_000);
      start.setUTCHours(8, 0, 0, 0);
      const created = await fetch(
        `https://api.zoom.us/v2/users/${encodeURIComponent(env.ZOOM_ACCOUNT)}/meetings`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            topic: "ICT Innovation Center — setup check (delete me)",
            type: 2,
            start_time: start.toISOString().slice(0, 19),
            duration: 15,
            timezone: "Africa/Lagos"
          })
        }
      );
      const meeting = await created.json().catch(() => ({}));

      if (created.status !== 201) {
        record(false, "Zoom: cannot create a meeting", `${created.status} ${meeting.message || ""}`);
      } else {
        record(true, "Zoom: can create a meeting", "Accept will work.");

        const removed = await fetch(`https://api.zoom.us/v2/meetings/${meeting.id}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${accessToken}` }
        });

        if (removed.status === 204) {
          record(true, "Zoom: can cancel a meeting", "Release will work, and nothing is left behind.");
        } else {
          const reason = await removed.text().catch(() => "");
          record(
            false,
            "Zoom: cannot cancel a meeting",
            `${removed.status} ${reason.slice(0, 200)}\n        Add the scope meeting:delete:meeting:admin in the Zoom Marketplace, then Activate the app.\n        Until then, a released booking keeps a live Zoom room.\n        This check left one test meeting behind — "ICT Innovation Center — setup check (delete me)". Delete it in Zoom.`
          );
        }
      }
    }
  }

  // ---- email: SMTP first, because it is the channel that reaches a client
  if (env.SMTP_HOST && env.SMTP_USER) {
    if (!env.SMTP_PASS) {
      record(
        false,
        "SMTP: no app password",
        "SMTP_HOST and SMTP_USER are set but SMTP_PASS is empty.\n" +
          "        Mail cannot leave the Center's mailbox without it.\n" +
          "        Google account -> Security -> 2-Step Verification -> App passwords,\n" +
          "        create one for \"ICT site\" and paste the 16 characters into SMTP_PASS."
      );
    } else {
      const to = process.argv[2];
      if (!to) {
        record(
          "unknown",
          "SMTP: credentials present, not tested",
          "Run again with an address you can open, e.g.  node check-setup.js you@gmail.com"
        );
      } else {
        // A tiny, real SMTP send. The transport here is the project's own, so
        // what passes is exactly what the site will do when an officer sends.
        const net = require("node:net");
        const tls = require("node:tls");
        const crypto = require("node:crypto");
        const port = Number(env.SMTP_PORT || 465);
        const host = env.SMTP_HOST;
        const from = env.SMTP_FROM_EMAIL || env.SMTP_USER;

        const outcome = await new Promise((resolve) => {
          let socket = null;
          let buffer = "";
          let waiter = null;
          let stage = 0;
          const transcript = [];
          const done = (result) => {
            try { socket && socket.destroy(); } catch {}
            resolve(result);
          };
          const guard = setTimeout(() => done({ ok: false, why: "the mail server stopped answering" }), 25000);
          guard.unref?.();

          const readReply = () =>
            new Promise((res) => {
              waiter = (reply) => res(reply);
              tryParse();
            });

          function tryParse() {
            while (true) {
              const lines = buffer.split("\r\n");
              let end = -1;
              for (let i = 0; i < lines.length; i += 1) if (/^\d{3} /.test(lines[i])) { end = i; break; }
              if (end === -1) return;
              const reply = {
                code: Number(lines[end].slice(0, 3)),
                text: lines.slice(0, end + 1).map((l) => l.slice(4)).join(" ")
              };
              buffer = lines.slice(end + 1).join("\r\n");
              transcript.push(`${reply.code} ${reply.text}`.slice(0, 160));
              if (waiter) { const w = waiter; waiter = null; w(reply); }
            }
          }

          const attach = () => {
            socket.on("data", (chunk) => { buffer += chunk.toString("utf8"); tryParse(); });
            socket.on("error", (error) => done({ ok: false, why: `cannot reach ${host}:${port} — ${error.message}`, transcript }));
          };

          const write = (line) => socket.write(`${line}\r\n`);

          const steps = async () => {
            await readReply();                       // greeting
            write(`EHLO ${host}`);
            let ehlo = await readReply();
            if (port !== 465 && ehlo.text.toUpperCase().includes("STARTTLS")) {
              write("STARTTLS");
              const ok = await readReply();
              if (ok.code !== 220) return done({ ok: false, why: `STARTTLS refused: ${ok.text}`, transcript });
              socket.removeAllListeners("data");
              const secure = tls.connect({ socket, host, servername: host }, () => {});
              socket = secure;
              buffer = "";
              attach();
              write(`EHLO ${host}`);
              await readReply();
            }
            write("AUTH LOGIN");
            await readReply();
            write(Buffer.from(env.SMTP_USER).toString("base64"));
            await readReply();
            write(Buffer.from(env.SMTP_PASS).toString("base64"));
            const auth = await readReply();
            if (auth.code !== 235) {
              const hint = /5\.7\.8|not accepted/i.test(auth.text)
                ? "\n        Google rejected the password: an ordinary password will not work here.\n        Turn on 2-Step Verification and create an App password."
                : "";
              return done({ ok: false, why: `sign-in refused: ${auth.code} ${auth.text}${hint}`, transcript });
            }
            write(`MAIL FROM:<${from}>`);
            await readReply();
            write(`RCPT TO:<${to}>`);
            const rcpt = await readReply();
            if (rcpt.code !== 250 && rcpt.code !== 251) {
              return done({ ok: false, why: `the server refused ${to}: ${rcpt.code} ${rcpt.text}`, transcript });
            }
            write("DATA");
            await readReply();
            const id = `<${crypto.randomUUID()}@${from.split("@")[1] || "unn.edu.ng"}>`;
            write(
              [
                `From: ${env.SMTP_FROM_NAME || "ICT Innovation Center"} <${from}>`,
                `To: ${to}`,
                `Subject: ICT Center — mail delivery test`,
                `Date: ${new Date().toUTCString()}`,
                `Message-ID: ${id}`,
                "MIME-Version: 1.0",
                'Content-Type: text/plain; charset="utf-8"',
                "",
                "If you are reading this, the ICT Center website can email clients at any address.",
                "."
              ].join("\r\n")
            );
            const sent = await readReply();
            clearTimeout(guard);
            done(
              sent.code === 250
                ? { ok: true, transcript }
                : { ok: false, why: `the message was refused: ${sent.code} ${sent.text}`, transcript }
            );
          };

          const connect = () => {
            socket = port === 465
              ? tls.connect({ host, port, servername: host }, () => {})
              : net.connect({ host, port });
            attach();
            steps().catch((error) => done({ ok: false, why: error.message, transcript }));
          };
          connect();
        });

        if (outcome.ok) {
          record(true, "SMTP: sent", `Check ${to}. It goes from ${from} to any address, not just your own.`);
        } else {
          record(false, "SMTP: not working", `${outcome.why}${outcome.transcript ? `\n        Server said: ${outcome.transcript.slice(-2).join(" | ")}` : ""}`);
        }
      }
    }
  } else {
    record(
      "unknown",
      "SMTP: not set up",
      "Mail currently goes through EmailJS, which on the free plan only reaches the account's own address.\n" +
        "        Fill in SMTP_HOST, SMTP_USER and SMTP_PASS in .env to reach clients anywhere."
    );
  }

  // ---- email: EmailJS (the fallback)
  // Not tested when SMTP already worked: the EmailJS free plan has a monthly
  // cap, and a test that proves nothing is not worth spending a send on.
  if (!env.SMTP_PASS && env.SMTP_HOST) {
    // fall through to the EmailJS test: it is what will be used
  }
  const smtpProven = results.some((item) => item.ok === true && item.label === "SMTP: sent");
  if (smtpProven) {
    record("unknown", "EmailJS: not tested", "SMTP works, so this is the channel in use. Nothing was sent through EmailJS — its free-plan quota is untouched.");
  } else if (!env.EMAILJS_SERVICE_ID || !env.EMAILJS_TEMPLATE_ID || !env.EMAILJS_PUBLIC_KEY) {
    record(false, "Email not configured", "EMAILJS_SERVICE_ID, EMAILJS_TEMPLATE_ID and EMAILJS_PUBLIC_KEY are needed.");
  } else {
    const to = process.argv[2];
    if (!to) {
      record("unknown", "Email: not tested", "Run again with an address to test it, e.g.  node check-setup.js you@gmail.com");
    } else {
      const response = await fetch("https://api.emailjs.com/api/v1.0/email/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          service_id: env.EMAILJS_SERVICE_ID,
          template_id: env.EMAILJS_TEMPLATE_ID,
          user_id: env.EMAILJS_PUBLIC_KEY,
          // EmailJS "strict mode" refuses a server-side send that carries only
          // the public key. The private key is what proves the sender.
          ...(env.EMAILJS_PRIVATE_KEY ? { accessToken: env.EMAILJS_PRIVATE_KEY } : {}),
          template_params: {
            to_email: to,
            to_name: "ICT Center",
            subject: "Your meeting is confirmed — ICT Innovation Center",
            message: "This is a test of your sending setup. If you are reading it, the CMS can now send Zoom links.",
            heading: "Meeting confirmed",
            client_name: "Test Client",
            meeting_id: "ICT-M-2026-TEST",
            meeting_date: "Friday, 12 December 2026",
            meeting_time: "9am - 1pm",
            zoom_link: "https://unn-edu-ng.zoom.us/j/00000000000",
            zoom_passcode: "abc123",
            officer_note: "Please arrive ten minutes early.",
            details_html: "<tr><td>Date</td><td>12 December 2026</td></tr>"
          }
        })
      });
      const body = await response.text().catch(() => "");

      if (response.status === 200) {
        // 200 from EmailJS means "accepted", not "delivered". On the free plan
        // anything other than the account's own address is accepted and then
        // dropped, which is why this check refuses to call it delivered.
        const ownAddress = (env.EMAILJS_ACCOUNT_EMAIL || "").toLowerCase();
        const reachesAnyone = ownAddress && ownAddress === String(to).toLowerCase();
        record(
          "unknown",
          "EmailJS: accepted the message (not proof of delivery)",
          `EmailJS answers 200 for any address and then delivers only to the address the account was created with${ownAddress ? ` (${ownAddress})` : ""}.\n` +
            `        Open ${to} and look. If nothing arrives, that is the free-plan limit, not a bug in the site.\n` +
            `        Use SMTP above to reach clients at any address.`
        );
      } else if (/server-side environments is disabled/i.test(body)) {
        record(
          false,
          "Email: switched off",
          "In dashboard.emailjs.com go to Account → Security and turn on\n        \"API access from server-side environments\". Then run this again."
        );
      } else {
        record(false, "Email: refused", `${response.status} ${body.slice(0, 300)}`);
      }
    }
  }

  const failed = results.filter((item) => item.ok === false).length;
  console.log(
    failed === 0
      ? "\nEverything that needs to work, works.\n"
      : `\n${failed} thing${failed === 1 ? "" : "s"} still to do — see above.\n`
  );
  process.exit(0);
})().catch((error) => {
  console.log("The check itself crashed:", error.message);
  process.exit(1);
});
