#!/usr/bin/env node
"use strict";
/* Deterministic, entirely fictional undergraduate test records. No CSV/form input. */
const fs = require("node:fs");
const path = require("node:path");
const catalog = require("./programmes.json");
const COUNT = 25000;
const CURRENT_ADMISSION_YEAR = 2025; // 2025/26 cohort = 100 level
const names = [
  "Adaku", "Binta", "Chika", "Dara", "Ebere", "Fola", "Godiya", "Hauwa",
  "Ifunanya", "Jide", "Kamsi", "Ladi", "Muna", "Nkiru", "Obinna", "Peace",
  "Rukayat", "Sani", "Tari", "Uche", "Vera", "Wale", "Yemi", "Zara",
  "Adaora", "Bolaji", "Chidera", "Damilola", "Ezinne", "Farouk", "Gideon", "Halima"
];
const surnames = [
  "Adebayo", "Bello", "Chukwu", "Danladi", "Ezeani", "Fashola", "Garba", "Hassan",
  "Ibe", "Jibril", "Kalu", "Lawal", "Madu", "Nwosu", "Okoro", "Peter",
  "Qasim", "Raji", "Sule", "Tijani", "Umeh", "Vaughan", "Waziri", "Yakubu",
  "Zubair", "Ajayi", "Balogun", "Chinwe", "Dike", "Ekwueme", "Faruq", "Gyang"
];
const programmes = Object.entries(catalog.faculties).flatMap(([faculty, lengths]) =>
  Object.entries(lengths).flatMap(([years, departments]) =>
    departments.map((department) => ({ faculty, department, years: Number(years) }))
  )
);
const students = Array.from({ length: COUNT }, (_, i) => {
  const programme = programmes[i % programmes.length];
  const cohortIndex = Math.floor(i / programmes.length) % programme.years;
  const admissionYear = CURRENT_ADMISSION_YEAR - cohortIndex;
  // Six-digit numeric part, like the UNN 2021/123456 format. These numbers are
  // reserved only by this test generator; they are NOT university-issued IDs.
  const registrationNumber = `${admissionYear}/${String(200000 + i).padStart(6, "0")}`;
  const first = names[(i * 13 + Math.floor(i / 32)) % names.length];
  const middle = names[(i * 7 + 11 + Math.floor(i / names.length)) % names.length];
  const last = surnames[(i * 17 + Math.floor(i / 29)) % surnames.length];
  return {
    fullName: `${last} ${first} ${middle}`,
    registrationNumber,
    level: `${(cohortIndex + 1) * 100} Level`,
    department: programme.department,
    faculty: programme.faculty,
    // .invalid is non-deliverable by design: never use @unn.edu.ng for dummies.
    email: `student${String(i + 1).padStart(5, "0")}@students.invalid`,
    photo: "/assets/student-avatar.svg",
    synthetic: true
  };
});
const output = path.join(__dirname, "students.json");
fs.writeFileSync(output, `${JSON.stringify(students, null, 2)}\n`);
const byYear = Object.fromEntries([2020, 2021, 2022, 2023, 2024, 2025].map((y) =>
  [y, students.filter((s) => s.registrationNumber.startsWith(`${y}/`)).length]
));
console.log(`Generated ${students.length} synthetic students across ${programmes.length} undergraduate programmes / ${Object.keys(catalog.faculties).length} faculties.`);
console.log(`Admission years: ${JSON.stringify(byYear)}`);
console.log(`Saved ${output}`);
