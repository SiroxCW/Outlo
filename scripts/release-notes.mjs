#!/usr/bin/env node
// Prints the notes of a version from CHANGELOG.md, for its release on GitHub. A test version
// like 1.0.0-rc.1 takes the notes of 1.0.0. Fails when the changelog has no notes for it.
import { readFile } from 'node:fs/promises';

const version = process.argv[2]?.replace(/^v/, '').replace(/-.*$/, '');
if (!version) {
  console.error('Usage: release-notes.mjs <version>');
  process.exit(2);
}
const changelog = await readFile(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
const lines = changelog.split('\n');
const start = lines.findIndex((line) => line.trim() === `## ${version}`);
if (start === -1) {
  console.error(`CHANGELOG.md has no section "## ${version}"`);
  process.exit(1);
}
const end = lines.findIndex((line, index) => index > start && /^## /.test(line));
const notes = lines
  .slice(start + 1, end === -1 ? undefined : end)
  .join('\n')
  .trim();
if (!notes) {
  console.error(`The section "## ${version}" in CHANGELOG.md is empty`);
  process.exit(1);
}
console.log(notes);
