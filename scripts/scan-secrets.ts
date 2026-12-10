// Fails if any secret value from .env (or a known key pattern) appears in tracked files or git history.
import '../src/core/config.js';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { ROOT } from '../src/core/config.js';

const env = readFileSync(`${ROOT}/.env`, 'utf8')
  .split('\n')
  .map((l) => /^([A-Z0-9_]+)=(.*)$/.exec(l))
  .filter(Boolean)
  .map((m) => ({ k: m![1], v: m![2].replace(/^['"]|['"]$/g, '') }));
const values = new Set<string>();
for (const { k, v } of env) {
  if (/KEY|TOKEN|SECRET/.test(k) && v.length >= 12) values.add(v);
  const apiKey = /api-key=([A-Za-z0-9-]{8,})/.exec(v)?.[1];
  if (apiKey) values.add(apiKey);
}
const patterns = ['CG-[A-Za-z0-9]{20,}', 'gsk_[A-Za-z0-9]{30,}', 'api-key=[0-9a-f-]{20,}'];
let bad = 0;
const git = (args: string[]) => spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
const revs = execFileSync('git', ['rev-list', '--all'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean);
for (const v of values) {
  const r1 = git(['grep', '-I', '-l', '-F', '--', v]); // working tree (tracked)
  const r2 = revs.length ? git(['grep', '-I', '-l', '-F', '--', v, ...revs]) : { stdout: '' };
  if (String(r1.stdout).trim() || String(r2.stdout).trim()) {
    bad++;
    console.error(`LEAK: a secret value from .env (${v.slice(0, 4)}…) appears in:\n${r1.stdout}${r2.stdout}`);
  }
}
for (const p of patterns) {
  const r = git(['grep', '-I', '-n', '-E', '--', p]);
  const hits = String(r.stdout).split('\n').filter((l) => l && !l.includes('scripts/scan-secrets.ts') && !l.includes('docs/'));
  if (hits.length) {
    bad++;
    console.error(`PATTERN ${p} matched:\n${hits.join('\n')}`);
  }
}
const untracked = git(['ls-files', '--others', '--exclude-standard']).stdout;
console.log(bad ? 'FAILED' : `OK: ${values.size} secret values checked across working tree + ${revs.length} commits; untracked-unignored files: ${untracked.trim() ? untracked.trim().split('\n').length : 0}`);
process.exit(bad ? 1 : 0);
