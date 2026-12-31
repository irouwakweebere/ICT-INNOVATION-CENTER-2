#!/usr/bin/env node
"use strict";
const assert = require("node:assert/strict");
const students = require("./students.json");
const catalogue = require("./programmes.json");
const programmes = new Map(Object.entries(catalogue.faculties).flatMap(([faculty, years]) =>
  Object.entries(years).flatMap(([length, names]) =>
    names.map((name) => [name, { faculty, years: Number(length) }]))));
assert.equal(students.length, 25000);
assert.equal(new Set(students.map((student) => student.registrationNumber)).size, 25000);
for (const student of students) {
  const programme = programmes.get(student.department);
  assert.ok(programme, student.department);
  assert.equal(student.faculty, programme.faculty);
  assert.match(student.fullName, /\S+ \S+ \S+/);
  const [year, number] = student.registrationNumber.split("/").map(Number);
  assert.ok(Number.isInteger(year) && /^\d{4}\/\d{6}$/.test(student.registrationNumber));
  assert.ok(number >= 200000 && number < 225000);
  const expectedLevel = (2025 - year + 1) * 100;
  assert.equal(student.level, `${expectedLevel} Level`, student.registrationNumber);
  assert.ok(expectedLevel >= 100 && expectedLevel <= programme.years * 100, student.registrationNumber);
  assert.match(student.email, /^student\d{5}@students\.invalid$/);
  assert.equal(student.photo, "/assets/student-avatar.svg");
  assert.equal(student.synthetic, true);
}
assert.equal(new Set(students.map((s) => s.department)).size, programmes.size);
assert.equal(new Set(students.map((s) => s.faculty)).size, Object.keys(catalogue.faculties).length);
console.log(`Validated ${students.length} synthetic records, ${programmes.size} programmes and ${Object.keys(catalogue.faculties).length} faculties.`);
