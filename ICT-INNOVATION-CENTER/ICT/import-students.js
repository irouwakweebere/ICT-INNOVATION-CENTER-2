#!/usr/bin/env node
/**
 * Turn the Google Form's student responses into the roster the portal reads.
 *
 *   node import-students.js ~/Downloads/responses.csv
 *   node import-students.js responses.csv --out data/students.json
 *   node import-students.js responses.csv --dry-run
 *
 * Why this exists as a file and not a live connection: the portal must keep
 * working on whatever server the Centre ends up with, including one with no
 * internet access and no Google account. So the Google side ends at a file. The
 * site reads that file and nothing else, and swapping the roster is dropping in
 * a new file — no code change, no new dependency, nothing to re-authorise.
 *
 * Only the identity columns are taken. The form asks plenty of yes/no and
 * checkbox questions about what the student needs; none of that belongs in a
 * record that answers "is this person who they say they are", so it is dropped
 * on the floor here rather than being carried around and forgotten about.
 *
 * Column names are matched by meaning, not by exact text, because a Google Form
 * header is whatever the person typing it wrote — "Reg Number", "Registration
 * Number", "Matric No", "REG. NO." all mean the same column.
 */
const fs = require("fs");
const path = require("path");

/* -------------------------------------------------------------------------- */
/* Reading the export                                                         */
/* -------------------------------------------------------------------------- */

/**
 * A CSV reader that understands what Google Sheets actually emits.
 *
 * Written by hand rather than pulled from npm: the project has no dependencies,
 * and a roster import is not the place to discover that a package broke. It
 * handles quoted fields with embedded commas, doubled quotes, and embedded
 * newlines — a student's address or a comment will contain all three.
 */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;

  // A byte-order mark is invisible and would otherwise become part of the first
  // header, so the first column would quietly fail to match.
  const input = text.replace(/^\uFEFF/, "");

  for (let i = 0; i < input.length; i += 1) {
    const char = input[i];

    if (quoted) {
      if (char === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
      continue;
    }

    if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\r") {
      // Swallow; the \n that follows ends the row.
    } else if (char === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += char;
    }
  }

  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }

  return rows.filter((entries) => entries.some((entry) => String(entry).trim() !== ""));
}

/** Google's own JSON export, or a JSON array of objects. */
function parseJson(text) {
  const parsed = JSON.parse(text);
  const list = Array.isArray(parsed) ? parsed : parsed.students || parsed.responses;
  if (!Array.isArray(list)) throw new Error("expected a JSON array of records");
  return list;
}

/* -------------------------------------------------------------------------- */
/* Working out which column is which                                          */
/* -------------------------------------------------------------------------- */

/**
 * What each field can be called on a form.
 *
 * Ordered longest-first within a field, because "Registration Number" must win
 * over "Number" and "Level" must not swallow "Level of Study (e.g. 400)".
 */
const FIELD_HINTS = {
  registrationNumber: [
    "registration number", "registration no", "reg number", "reg no", "reg. no",
    "matriculation number", "matric number", "matric no", "matric",
    "registrationnumber", "regnumber", "regno", "matricno", "reg num"
  ],
  fullName: [
    "full name", "fullname", "student name", "your name", "name of student",
    "names", "name"
  ],
  department: ["department", "dept", "course of study", "programme of study"],
  faculty: ["faculty"],
  programme: ["programme", "program", "degree", "course"],
  gender: ["gender", "sex"],
  phone: ["phone number", "phone", "mobile number", "mobile", "telephone", "tel", "gsm"],
  email: ["email address", "e-mail address", "email", "e-mail"],
  level: ["level of study", "current level", "year of study", "level", "year"]
};

/** "Reg. Number (UNN)" -> "reg number unn" */
function normalizeHeader(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/\(.*?\)/g, " ")      // drop bracketed asides
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Which field does this header mean, if any? */
function fieldForHeader(header) {
  const text = normalizeHeader(header);
  if (!text) return null;

  // Exact match first, so a column literally called "Name" is the name and a
  // column called "Name of Guardian" is not.
  for (const [field, hints] of Object.entries(FIELD_HINTS)) {
    if (hints.includes(text)) return field;
  }

  // Then a prefix match, longest hint first, so "reg number unn" still reads as
  // a registration number and "phone number whatsapp" as a phone.
  const candidates = [];
  for (const [field, hints] of Object.entries(FIELD_HINTS)) {
    for (const hint of hints) {
      if (text.startsWith(hint) || text === hint) candidates.push({ field, hint });
    }
  }
  candidates.sort((a, b) => b.hint.length - a.hint.length);
  return candidates.length ? candidates[0].field : null;
}

/**
 * Map the sheet's columns onto our fields.
 *
 * A registration number and a name are the two the portal cannot work without,
 * so the import refuses to guess past a missing one — a roster without them
 * would load cleanly and then fail every lookup, which is far worse than an
 * error at import time.
 */
function mapColumns(headerRow) {
  const mapping = {};
  const seen = {};

  headerRow.forEach((header, index) => {
    const field = fieldForHeader(header);
    if (!field) return;
    // First column wins when a form has two "Department" columns.
    if (mapping[field] !== undefined) {
      seen[field] = seen[field] || [headerRow[mapping[field]]];
      seen[field].push(header);
      return;
    }
    mapping[field] = index;
  });

  const missing = ["registrationNumber", "fullName"].filter((field) => mapping[field] === undefined);
  return { mapping, missing, duplicated: seen };
}

/* -------------------------------------------------------------------------- */
/* Cleaning the values                                                        */
/* -------------------------------------------------------------------------- */

/** Collapse whitespace and trim — Sheets exports carry stray spaces. */
function clean(value) {
  return String(value === undefined || value === null ? "" : value)
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Registration numbers, in the one shape the portal compares.
 *
 * Google Forms happily records "unn/2021/240001", "2021/240001 " and
 * "2021-240001" for the same person. The portal's own normaliser is the
 * authority on matching, so the roster simply keeps what was submitted, tidied;
 * normalising twice in two places is how the two drift apart.
 */
function tidyRegistrationNumber(value) {
  return clean(value).toUpperCase().replace(/\s+/g, "");
}

/**
 * The portal's own registration-number key: uppercase, no "UNN" prefix, no
 * spaces, dashes read as slashes.
 *
 * Deliberately the same rule as normalizeRegistrationNumber() in server.js. It
 * is repeated rather than imported because this is a script you can copy to any
 * machine on its own; when that rule changes, both copies change together, and
 * the import reports duplicates by this key so a drift shows up immediately.
 */
function registrationKey(value) {
  return String(value || "")
    .toUpperCase()
    .replace(/^UNN[/\s-]*/, "")
    .replace(/\s+/g, "")
    .replace(/-/g, "/");
}

/**
 * Title case, word by word.
 *
 * Decided per word rather than per name, because a real export contains
 * "Chikelu chijindu" and "ugwu chinecherem Sonia" — mixed case overall, wrong
 * within. A name is not a sentence: "Mary-jane" and "O'brien" keep their
 * internal capitalisation and hyphen, and a word already in capitals is left
 * alone so an acronym survives.
 */
function tidyName(value) {
  const text = clean(value);
  if (!text) return "";
  return text
    .split(" ")
    .map((word) => {
      if (!word) return word;
      // Already shouting ("OKAFOR") or already capitalised ("McDonald"): only
      // the first letter is our business.
      if (word === word.toUpperCase() || word === word[0].toUpperCase() + word.slice(1)) {
        return word === word.toUpperCase()
          ? word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
          : word;
      }
      return word
        .toLowerCase()
        // Capitalise after the start and after a hyphen: "Mary-jane" -> "Mary-Jane".
        .replace(/(^|[-'])([a-z])/g, (_, mark, letter) => mark + letter.toUpperCase());
    })
    .join(" ");
}

/**
 * Spelling the portal will use, where the form's spelling is only a typo.
 *
 * Students typed "Lary and information science" and "Libary and information
 * science" for the same department. Left alone, the CMS shows three spellings
 * of one department and the officer cannot filter by it.
 *
 * Only unambiguous corrections are listed. Nothing here rewrites a department
 * the university may genuinely name differently — "Library and Information
 * Science" is the only intent that "Lary and information science" can have, but
 * "Education and political science" is left exactly as the student wrote it,
 * because that one is a judgement, not a typo.
 */
const DEPARTMENT_FIXES = {
  // Misspellings of Library and Information Science.
  "lary and information science": "Library and Information Science",
  "libary and information science": "Library and Information Science",
  "library and information science": "Library and Information Science"
};

/** Faculties, spelled the many ways a free-text form collects them. */
const FACULTY_FIXES = {
  "physical science": "Physical Sciences",
  "physical sciences": "Physical Sciences",
  "biological science": "Biological Sciences",
  "biological sciences": "Biological Sciences",
  "vocational and technical education": "Vocational and Technical Education",
  "vocational and technical e": "Vocational and Technical Education",
  "social science": "Social Sciences",
  "social sciences": "Social Sciences",
  "engineering": "Engineering",
  "education": "Education",
  "agriculture": "Agriculture",
  "arts": "Arts",
  "law": "Law",
  "health sciences": "Health Sciences",
  "pharmaceutical sciences": "Pharmaceutical Sciences",
  "veterinary medicine": "Veterinary Medicine",
  "environmental studies": "Environmental Studies",
  "business administration": "Business Administration"
};

/** A department name the portal will show, corrected only where that is certain. */
function tidyDepartment(value) {
  const text = clean(value);
  if (!text) return "";
  const fixed = DEPARTMENT_FIXES[text.toLowerCase()];
  if (fixed) return fixed;
  // Otherwise keep the student's words, tidied: sentence case, no stray spaces.
  return text
    .toLowerCase()
    .replace(/(^|\s|\/)([a-z])/g, (_, mark, letter) => mark + letter.toUpperCase())
    .replace(/\bAnd\b/g, "and")
    .replace(/\bOf\b/g, "of")
    .replace(/\bFor\b/g, "for")
    .replace(/\bIn\b/g, "in")
    .replace(/\bThe\b/g, "the");
}

/** The faculty, with the common renderings folded together. */
function tidyFaculty(value) {
  const text = clean(value);
  if (!text) return "";
  return FACULTY_FIXES[text.toLowerCase()] || text;
}

const LEVEL_WORDS = ["100", "200", "300", "400", "500", "600", "700"];

/** "400 level", "4th year", "400L" -> "400 Level". Left as-is if unreadable. */
function tidyLevel(value) {
  const text = clean(value);
  if (!text) return "";
  // "400L" has no word boundary between the digits and the L, so it is tested
  // before the plain-number case rather than after it.
  const short = text.match(/([1-7])00\s*L\b/i) || text.match(/\b([1-7])L\b/i);
  if (short) return `${short[1]}00 Level`;
  const digits = text.match(/\b([1-7])00\b/);
  if (digits) return `${digits[1]}00 Level`;
  const year = text.match(/\b([1-7])(?:st|nd|rd|th)?\s*(?:year|level)\b/i);
  if (year) return `${year[1]}00 Level`;
  return text;
}

/**
 * Which of two names to keep for the same student.
 *
 * "Peace Chidinma Okafor" beats "Peace C. Okafor": an initial carries less than
 * the word it stands for, and the fuller version is what the student will type
 * when they come to the portal. Word count decides, then length, then the later
 * submission — so a genuine correction still wins when both are equally full.
 */
function betterName(later, earlier) {
  if (!earlier) return later;
  if (!later) return earlier;
  const words = (value) => value.split(/\s+/).filter(Boolean).length;
  const initialish = (value) => (value.match(/\b[A-Z]\.?\b/g) || []).length;
  if (words(later) !== words(earlier)) return words(later) > words(earlier) ? later : earlier;
  const laterInitials = initialish(later);
  const earlierInitials = initialish(earlier);
  if (laterInitials !== earlierInitials) return laterInitials < earlierInitials ? later : earlier;
  if (later.length !== earlier.length) return later.length > earlier.length ? later : earlier;
  return later;
}

function tidyGender(value) {
  const text = clean(value).toLowerCase();
  if (!text) return "";
  if (text.startsWith("m")) return "Male";
  if (text.startsWith("f")) return "Female";
  return clean(value);
}

/* -------------------------------------------------------------------------- */
/* Building the roster                                                        */
/* -------------------------------------------------------------------------- */

function buildRecords(rows, mapping) {
  const records = [];
  const skipped = [];
  const duplicates = new Map();

  rows.forEach((row, index) => {
    const at = (field) => (mapping[field] === undefined ? "" : row[mapping[field]]);

    const registrationNumber = tidyRegistrationNumber(at("registrationNumber"));
    const fullName = tidyName(at("fullName"));

    // A row without either of these cannot be looked up, so it is reported
    // rather than stored. This is usually the form's own first row or a stray
    // note someone typed at the bottom of the sheet.
    if (!registrationNumber || !fullName) {
      skipped.push({
        row: index + 2, // +1 for the header, +1 because spreadsheets count from 1
        registrationNumber: registrationNumber || "(none)",
        fullName: fullName || "(none)",
        reason: !registrationNumber ? "no registration number" : "no name"
      });
      return;
    }

    const record = {
      registrationNumber,
      fullName,
      department: tidyDepartment(at("department")),
      faculty: tidyFaculty(at("faculty")),
      programme: clean(at("programme")),
      gender: tidyGender(at("gender")),
      phone: clean(at("phone")),
      email: clean(at("email")).toLowerCase(),
      level: tidyLevel(at("level"))
    };

    // Two submissions for one reg number: the later one wins, because a student
    // who fills the form twice meant to correct the first. Both are counted and
    // reported so nobody wonders where a row went.
    //
    // The match is on the portal's own normalised key, not the raw text. A form
    // collects "UNN/2021/240001" one day and "2021/240001" the next from the
    // same student, and comparing the strings would file them as two people —
    // leaving the portal to pick whichever it happened to load last.
    const key = registrationKey(registrationNumber);
    const existing = records.findIndex((entry) => registrationKey(entry.registrationNumber) === key);
    if (existing >= 0) {
      // Two submissions for one student. The later one usually corrects the
      // first, so it wins — but not when it is the poorer record: "Peace C.
      // Okafor" on the second attempt would throw away the fuller name from the
      // first, and a name is what the portal checks them against. So the later
      // one wins on everything, except that any field it left blank or
      // abbreviated keeps the better value already held.
      const earlier = records[existing];
      for (const field of ["department", "faculty", "programme", "gender", "phone", "email", "level"]) {
        if (!record[field] && earlier[field]) record[field] = earlier[field];
      }
      record.fullName = betterName(record.fullName, earlier.fullName);
      records.splice(existing, 1);
      duplicates.set(key, (duplicates.get(key) || 1) + 1);
    } else {
      duplicates.set(key, 1);
    }

    records.push(record);
  });

  records.sort((a, b) =>
    a.fullName.localeCompare(b.fullName, "en", { sensitivity: "base" })
  );

  const repeated = [...duplicates.entries()].filter(([, count]) => count > 1).map(([reg, count]) => ({ reg, count }));
  return { records, skipped, repeated };
}

/* -------------------------------------------------------------------------- */
/* Command line                                                               */
/* -------------------------------------------------------------------------- */

function parseArgs(argv) {
  const args = { input: "", out: path.join(__dirname, "data", "students.json"), dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--out") {
      args.out = argv[i + 1] || args.out;
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      args.help = true;
    } else if (!args.input) {
      args.input = arg;
    }
  }
  return args;
}

function usage() {
  console.log(`Turn the Google Form's responses into the portal's student roster.

  node import-students.js <responses.csv> [--out data/students.json] [--dry-run]

Download the responses from Google:
  1. Open the form -> Responses -> the green Sheets icon, to link a Sheet.
  2. In that Sheet: File -> Download -> Comma-separated values (.csv).
  3. Run this on the file. It writes data/students.json and prints what it did.

Then point the site at the file, in .env:

  STUDENT_RECORDS_FILE=data/students.json

Columns are recognised by their heading, so "Reg Number", "Matric No" and
"Registration Number" all work. Only identity columns are kept: registration
number, name, department, faculty, programme, gender, phone, email, level.
Every other question on the form is ignored.`);
}

function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help || !args.input) {
    usage();
    process.exit(args.help ? 0 : 1);
  }

  const source = path.resolve(args.input);
  if (!fs.existsSync(source)) {
    console.error(`No such file: ${source}`);
    process.exit(1);
  }

  const text = fs.readFileSync(source, "utf8");
  const isJson = source.toLowerCase().endsWith(".json") || /^\s*[[{]/.test(text);
  const recordsInput = isJson ? parseJson(text) : null;

  let built;
  let mapping;

  if (recordsInput) {
    // JSON already names its fields; the same word-matching still applies so a
    // hand-written export with the same odd headers works too.
    const headerRow = Object.keys(recordsInput[0] || {});
    const mapped = mapColumns(headerRow);
    if (mapped.missing.length) {
      console.error(`Cannot build a roster: no column for ${mapped.missing.join(" and ")}.`);
      console.error(`Columns found: ${headerRow.join(", ")}`);
      process.exit(1);
    }
    const rows = recordsInput.map((record) => headerRow.map((key) => record[key]));
    mapping = mapped.mapping;
    built = buildRecords(rows, mapping);
    mapping = { ...mapped, headerRow };
  } else {
    const rows = parseCsv(text);
    if (rows.length < 2) {
      console.error("That file has a header and no responses.");
      process.exit(1);
    }
    const [headerRow, ...body] = rows;
    const mapped = mapColumns(headerRow);
    if (mapped.missing.length) {
      console.error(`Cannot build a roster: no column for ${mapped.missing.join(" and ")}.`);
      console.error("");
      console.error("The file's columns are:");
      headerRow.forEach((header, i) => console.error(`  ${i + 1}. ${header}`));
      console.error("");
      console.error("Rename the registration-number and name columns to say so, or send it");
      console.error("to me as it is and I will handle that form's wording.");
      process.exit(1);
    }
    mapping = { ...mapped, headerRow };
    built = buildRecords(body, mapped.mapping);
  }

  const { records, skipped, repeated } = built;

  console.log("");
  console.log(`  Read ${args.input}`);
  console.log(`  Columns recognised:`);
  for (const field of ["registrationNumber", "fullName", "department", "faculty", "programme", "gender", "phone", "email", "level"]) {
    const header = mapping.headerRow[mapping.mapping[field]];
    console.log(`    ${field.padEnd(18)} ${header === undefined ? "- not in this file -" : header}`);
  }
  console.log("");
  console.log(`  Students: ${records.length}`);

  if (repeated.length) {
    console.log(`  Filled in more than once: ${repeated.length} (merged — the later answers, keeping any fuller name)`);
    for (const entry of repeated.slice(0, 10)) console.log(`    ${entry.reg} appeared ${entry.count} times`);
    if (repeated.length > 10) console.log(`    ... and ${repeated.length - 10} more`);
  }

  if (skipped.length) {
    console.log(`  Skipped: ${skipped.length} row(s) that cannot be looked up`);
    for (const entry of skipped.slice(0, 10)) {
      console.log(`    row ${entry.row}: ${entry.reason} (${entry.registrationNumber} / ${entry.fullName})`);
    }
    if (skipped.length > 10) console.log(`    ... and ${skipped.length - 10} more`);
  }

  if (mapping.duplicated && Object.keys(mapping.duplicated).length) {
    console.log("");
    console.log("  Heads up — these fields appear in more than one column, first one used:");
    for (const [field, headers] of Object.entries(mapping.duplicated)) {
      console.log(`    ${field}: ${headers.join(" | ")}`);
    }
  }

  if (args.dryRun) {
    console.log("");
    console.log("  --dry-run: nothing written.");
    console.log("");
    return;
  }

  const out = path.resolve(args.out);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  // A tiny wrapper object, not a bare array, so the file can say where it came
  // from and when — the roster is a document someone will later ask about.
  const payload = {
    generatedAt: new Date().toISOString(),
    source: path.basename(source),
    count: records.length,
    students: records
  };
  fs.writeFileSync(out, `${JSON.stringify(payload, null, 2)}\n`);
  console.log("");
  console.log(`  Written: ${out}`);
  console.log("");
  console.log("  Point the site at it, in .env:");
  // Relative to the project folder when it lives there, absolute when it does
  // not — a path full of ../../ is worse than no advice at all.
  const shown = out.startsWith(path.join(__dirname, path.sep)) ? path.relative(__dirname, out) : out;
  console.log(`    STUDENT_RECORDS_FILE=${shown}`);
  console.log("");
  console.log("  Then restart the site. The portal banner stops saying SAMPLE.");
  console.log("");
}

if (require.main === module) main();
module.exports = { parseCsv, mapColumns, buildRecords, fieldForHeader, tidyLevel, tidyName };
