#!/usr/bin/env node
/* Make field-kit activation codes.

     node scripts/make_kit_codes.js 10            -> kit-001 .. kit-010
     node scripts/make_kit_codes.js 5 --from 11   -> kit-011 .. kit-015

   Writes, into kit-codes/ (gitignored):
     codes-<date>.csv   kit label + the code to print and put in each box
     codes-<date>.sql   only the hashes, for the API's database:
                        cd worker && npx wrangler@3.114.14 d1 execute <db> --remote --file ../kit-codes/codes-<date>.sql
   Prints only how many were made: the codes themselves never reach the
   terminal or git. A code is 16 characters from a 31-sign alphabet
   (79 bits), shown as GV-XXXX-XXXX-XXXX-XXXX; the server stores
   SHA-256("gvkit:" + the 16 characters), the same as worker/src/index.js. */
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const A = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // 31 signs, no I L O 0 1 (easy to misread)
// A plain byte % 31 would favour some letters; reject the top 8 values instead.
function randomChar() {
  for (;;) {
    const b = crypto.randomBytes(1)[0];
    if (b < 248) return A[b % 31];       // 248 = 8 * 31
  }
}
function makeCode() {
  let c = "";
  for (let i = 0; i < 16; i++) c += randomChar();
  return c;
}
const show = c => "GV-" + c.match(/.{4}/g).join("-");
const hash = c => crypto.createHash("sha256").update("gvkit:" + c).digest("hex");

const n = parseInt(process.argv[2], 10);
const fi = process.argv.indexOf("--from");
const from = fi > 0 ? parseInt(process.argv[fi + 1], 10) : 1;
if (!(n > 0 && n <= 1000) || !(from > 0)) {
  console.error("usage: node scripts/make_kit_codes.js <count 1-1000> [--from <first kit number>]");
  process.exit(2);
}
const dir = path.join(__dirname, "..", "kit-codes");
fs.mkdirSync(dir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 19);
const now = Date.now();
const csv = ["kit,code"], sql = [];
const seen = new Set();
for (let i = 0; i < n; i++) {
  let c; do { c = makeCode(); } while (seen.has(c));
  seen.add(c);
  const kit = "kit-" + String(from + i).padStart(3, "0");
  csv.push(`${kit},${show(c)}`);
  sql.push(`INSERT INTO field_codes (hash, kit, created) VALUES ('${hash(c)}', '${kit}', ${now});`);
}
const base = path.join(dir, "codes-" + stamp);
fs.writeFileSync(base + ".csv", csv.join("\n") + "\n", { mode: 0o600 });
fs.writeFileSync(base + ".sql",
  "CREATE TABLE IF NOT EXISTS field_codes (hash TEXT PRIMARY KEY, kit TEXT, created INTEGER NOT NULL, redeemed_by TEXT, redeemed_at INTEGER);\n" +
  sql.join("\n") + "\n");
console.log(`made ${n} codes: kit-codes/${path.basename(base)}.csv (keep private) and .sql (hashes only, for D1)`);
