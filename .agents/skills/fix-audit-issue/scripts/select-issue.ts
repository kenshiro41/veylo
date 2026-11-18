#!/usr/bin/env bun
/**
 * Extract one issue from a numbered Markdown audit document.
 * Usage: bun select-issue.ts <issue-number> [path-to-audit.md]
 * Read-only; no network or dependencies beyond Bun's Node compatibility.
 */ import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
function fail(message: string): never {
  process.stderr.write(`Error: ${message}\n`);
  process.exit(1);
}
const args = process.argv.slice(2);
if (args.length < 1 || args.length > 2 || !/^(?:#|問題)?\d+$/.test(args[0] ?? "")) {
  fail("Usage: bun select-issue.ts <number> [CODE_AUDIT.md]");
}
const issueNo = Number(args[0].replace(/^(?:#|問題)/, ""));
if (!Number.isSafeInteger(issueNo) || issueNo <= 0) fail("Issue number must be a positive integer");
const candidates = args[1]
  ? [resolve(args[1])]
  : [resolve("docs/CODE_AUDIT.md"), resolve("CODE_AUDIT.md")];
const available = candidates.filter((p) => existsSync(p));
if (available.length === 0) fail(`Audit file not found. Checked: ${candidates.join(", ")}`);
if (available.length > 1)
  fail(`Ambiguous audit file; pass the path explicitly: ${available.join(", ")}`);
const file = available[0];
const lines = readFileSync(file, "utf8").split(/\r?\n/);
const headingRe = /^(#{2,6})\s+(?:#\s*)?(\d+)[.．、):：]\s+(.+)\s*$/;
const headings: { level: number; line: number; title: string }[] = [];
for (let line = 0; line < lines.length; line++) {
  const match = headingRe.exec(lines[line] ?? "");
  if (!match || Number(match[2]) !== issueNo) continue;
  headings.push({ level: match[1].length, line, title: match[3].trim() });
}
if (headings.length === 0) fail(`Issue ${issueNo} has no numbered heading in ${file}`);
if (headings.length > 1) fail(`Duplicate headings for issue ${issueNo} in ${file}`);
const { level, line, title } = headings[0];
let end = lines.length;
for (let i = line + 1; i < lines.length; i++) {
  const m = /^(#{1,6})\s+\S/.exec(lines[i] ?? "");
  if (m && m[1].length <= level) {
    end = i;
    break;
  }
}
const candidateTableRow = lines.find((candidateLine) => {
  const m = /^\|\s*(\d+)\s*\|/.exec(candidateLine);
  return m && Number(m[1]) === issueNo;
});
process.stdout.write(`# Selected issue ${issueNo}\n`);
process.stdout.write(`Source: ${file}\n`);
process.stdout.write(`Title: ${title}\n`);
if (candidateTableRow) process.stdout.write(`Summary: ${candidateTableRow}\n`);
process.stdout.write("\n---\n\n");
process.stdout.write(lines.slice(line, end).join("\n").trim() + "\n");
