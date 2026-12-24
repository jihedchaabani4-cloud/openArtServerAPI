#!/usr/bin/env node
'use strict';
// One command before every commit:  npm run gate
// Runs: architecture ratchet, service catalog freshness, doc path check, secrets scan on the staged diff, full npm test.
// Paste the SUMMARY block it prints as evidence. `--fast` skips npm test.
const { spawnSync, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const fast = process.argv.includes('--fast');
const results = [];

function runNode(name, script, args = []) {
  const r = spawnSync(process.execPath, [path.join(__dirname, script), ...args], { cwd: ROOT, encoding: 'utf8' });
  const out = (r.stdout || '') + (r.stderr || '');
  const skipped = /SKIPPED/.test(out);
  results.push({ name, status: r.status === 0 ? (skipped ? 'SKIP' : 'PASS') : 'FAIL', out, detail: '' });
}

function secretsScan() {
  const PATTERNS = [
    [/sk-[A-Za-z0-9_-]{20,}/, 'API key (sk-...)'],
    [/eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}\./, 'JWT'],
    [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'private key'],
    [/Bearer\s+[A-Za-z0-9._~+\/-]{25,}/, 'bearer token'],
    [/(?:api[_-]?key|secret|token|password|passwd)["']?\s*[:=]\s*["'][^"'\s$<{]{12,}["']/i, 'hard-coded credential'],
  ];
  const diffs = [];
  try {
    diffs.push(['staged', execFileSync('git', ['diff', '--cached', '-U0', '--no-color'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28 })]);
    diffs.push(['unstaged', execFileSync('git', ['diff', '-U0', '--no-color'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28 })]);
  } catch (e) {
    results.push({ name: 'secrets scan (staged + unstaged diff)', status: 'SKIP', out: 'git not available here', detail: '' });
    return;
  }
  if (diffs.every(([, d]) => !d.trim())) {
    results.push({ name: 'secrets scan (staged + unstaged diff)', status: 'PASS', out: '', detail: 'nothing staged or modified' });
    return;
  }
  const hits = [];
  for (const [scope, diff] of diffs) {
    for (const line of diff.split('\n')) {
      if (!line.startsWith('+') || line.startsWith('+++') || line.includes('gate:allow-secret')) continue;
      for (const [re, label] of PATTERNS) if (re.test(line)) hits.push(`[${scope}] ${label}: ${line.slice(0, 60)}...`);
    }
  }
  results.push({ name: 'secrets scan (staged + unstaged diff)', status: hits.length ? 'FAIL' : 'PASS', out: hits.join('\n'), detail: '' });
}

function resolveActiveTestFiles() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const testCmd = String(pkg.scripts?.test || '');
  const patterns = [...testCmd.matchAll(/"([^"]+\.test\.js)"|(\S+\.test\.js)/g)].map((m) => m[1] || m[2]);
  const files = [];
  for (const pattern of patterns) {
    if (pattern.endsWith('/*.test.js')) {
      const relDir = pattern.slice(0, -'/*.test.js'.length);
      const absDir = path.join(ROOT, relDir);
      if (!fs.existsSync(absDir)) continue;
      for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.test.js')) {
          files.push(path.posix.join(relDir, entry.name));
        }
      }
    } else {
      files.push(pattern);
    }
  }
  return files.sort();
}

function npmTest() {
  const testFiles = resolveActiveTestFiles();
  if (!testFiles.length) {
    results.push({ name: 'npm test (active hermetic suite)', status: 'FAIL', out: 'No active test files resolved from package.json scripts.test', detail: 'tests=0' });
    return;
  }
  const r = spawnSync(process.execPath, ['--import', './tests/setup-env.js', '--test', ...testFiles], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28 });
  const rawOut = (r.stdout || '') + (r.stderr || '');
  const out = rawOut.replace(/\x1b\[[0-9;]*m/g, '');
  const pick = (k) => {
    const m = out.match(new RegExp(`^[ℹ#]\\s*${k}\\s+(\\d+)`, 'm'))
      || out.match(new RegExp(`^\\D*${k}\\s+(\\d+)`, 'm'));
    return m ? Number(m[1]) : null;
  };
  const skipped = pick('skipped');
  const skipLines = out.split(/\r?\n/).filter((l) => /^[ \t]*﹣\s+/.test(l) || /^ok \d+ .*# SKIP\b/.test(l));
  const hasSkips = (skipped || 0) > 0 || skipLines.length > 0;
  const detail = `tests=${pick('tests') ?? '?'} pass=${pick('pass') ?? '?'} fail=${pick('fail') ?? '?'} skipped=${skipped ?? '?'}${skipLines.length ? ` skipLines=${skipLines.length}` : ''}`;
  const failParts = [];
  if (hasSkips) {
    failParts.push(`SKIPPED TESTS/SUITES DETECTED (active suite forbids skips):\n${skipLines.length ? skipLines.join('\n') : `(summary reported skipped=${skipped})`}`);
  }
  if (r.status !== 0) {
    failParts.push(out.split('\n').slice(-80).join('\n'));
  }
  const status = r.status === 0 && !hasSkips ? 'PASS' : 'FAIL';
  results.push({ name: 'npm test (active hermetic suite)', status, out: failParts.join('\n\n'), detail });
}

runNode('arch-check (no new violations)', 'arch-check.cjs');
runNode('service catalog up to date', 'gen-service-catalog.cjs', ['--check']);
runNode('openapi & postman parity', 'gen-openapi.cjs', ['--check']);
runNode('doc paths exist', 'check-doc-paths.cjs');
secretsScan();
if (!fast) npmTest(); else results.push({ name: 'npm test', status: 'SKIP', out: '', detail: '--fast' });

for (const r of results) if (r.status === 'FAIL' && r.out) console.log(`\n--- ${r.name} ---\n${r.out.trim()}`);
console.log('\n=== GATE SUMMARY ===');
for (const r of results) console.log(`${r.status.padEnd(5)} ${r.name}${r.detail ? '  ' + r.detail : ''}`);
const failed = results.some((r) => r.status === 'FAIL');
console.log(`RESULT: ${failed ? 'FAIL' : 'PASS'}`);
process.exit(failed ? 1 : 0);
