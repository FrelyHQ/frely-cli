#!/usr/bin/env node
// Bump a docs.pin.json to the current FrelyHQ/docs main commit.
//
// The sites build from the pinned docs commit (reproducible), so docs changes
// reach a site only when the pin moves. .github/workflows/docs-pin-sync.yml
// runs this on a schedule (and on workflow_dispatch / repository_dispatch),
// commits the bump to main, then dispatches the site deploy workflow. The
// same file lives in friday-relay and frely-cli; keep the copies in sync.
//
// Safety rules:
// - Only fast-forward the pin: the target must be a descendant of the current
//   pin. A rewound or divergent docs main fails loudly instead of downgrading.
// - Only bump to a docs commit whose `check` job passed (docs check.yml).
//   A still-running check defers to the next scheduled run.
// - No change when the pin already equals docs main, so the bot commit can
//   never retrigger itself (the workflow also has no push trigger).
//
// Usage:
//   node .github/scripts/docs-pin-sync.mjs --pin <path> [--dry-run]
//   node .github/scripts/docs-pin-sync.mjs --print-deploy-dispatchable <workflow.yml>
// Env: DOCS_TARGET_SHA (explicit target instead of docs main),
//      DOCS_SKIP_CHECK_GATE=1 (skip the docs check gate; tests/local use).
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SHA_RE = /^[0-9a-f]{40}$/;

export function parsePin(text) {
  const pin = JSON.parse(text);
  if (typeof pin.repo !== 'string' || !pin.repo) throw new Error('docs.pin.json: repo must be a non-empty string');
  if (!SHA_RE.test(pin.sha ?? '')) throw new Error('docs.pin.json: sha must be a full commit SHA');
  return pin;
}

export function formatPin(pin) {
  return `${JSON.stringify({ repo: pin.repo, sha: pin.sha }, null, 2)}\n`;
}

/** Decide what to do with a pin given the target and their ancestry relation. */
export function decideBump({ current, target, currentIsAncestor, targetIsAncestor }) {
  if (!SHA_RE.test(current) || !SHA_RE.test(target)) throw new Error('decideBump: SHAs must be full commit SHAs');
  if (current === target) return { action: 'noop', reason: 'pin already at docs main' };
  if (currentIsAncestor) return { action: 'bump', reason: 'target is a descendant of the pin' };
  if (targetIsAncestor) return { action: 'fail', reason: 'docs main rewound behind the pin; refusing to downgrade' };
  return { action: 'fail', reason: 'docs main diverged from the pin; refusing to bump' };
}

/**
 * Gate on the docs repo `check` job for the target commit.
 * runs: [{ name, status, conclusion, id }] from the check-runs API.
 * Returns 'ok' | 'defer' | 'fail'. No check run at all is 'ok' only when the
 * caller knows checks may not exist; here it defers, because every docs main
 * commit gets a check run and a missing one usually means "not created yet".
 */
export function checkGate(runs) {
  const checks = runs.filter((run) => run.name === 'check').sort((a, b) => (b.id ?? 0) - (a.id ?? 0));
  if (checks.length === 0) return 'defer';
  const latest = checks[0];
  if (latest.status !== 'completed') return 'defer';
  return latest.conclusion === 'success' ? 'ok' : 'fail';
}

/**
 * Whether a deploy workflow can be started with `gh workflow run <file>
 * --ref main` and no inputs. The pre-CD landing/site workflows require a
 * `tag` input (retry an existing release tag); dispatching those without
 * inputs is rejected, so the sync workflow skips the dispatch with a warning
 * until the CD version (deploy main HEAD, no required inputs) lands.
 */
export function deployDispatchable(yamlText) {
  const lines = yamlText.split('\n');
  const start = lines.findIndex((line) => /^\s*workflow_dispatch\s*:/.test(line));
  if (start < 0) return false;
  const indent = lines[start].match(/^\s*/)[0].length;
  for (const line of lines.slice(start + 1)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const lineIndent = line.match(/^\s*/)[0].length;
    if (lineIndent <= indent) break;
    if (/^\s*required\s*:\s*true\s*$/.test(line)) return false;
  }
  return true;
}

export function repoSlug(repoUrl) {
  const match = /github\.com[/:]([^/]+)\/([^/.]+)(?:\.git)?$/.exec(repoUrl);
  if (!match) throw new Error(`cannot derive GitHub slug from ${repoUrl}`);
  return `${match[1]}/${match[2]}`;
}

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
}

function resolveTarget(pin) {
  const explicit = process.env.DOCS_TARGET_SHA?.trim();
  if (explicit) {
    if (!SHA_RE.test(explicit)) throw new Error(`DOCS_TARGET_SHA must be a full commit SHA, got: ${explicit}`);
    return explicit;
  }
  const out = git(['ls-remote', pin.repo, 'refs/heads/main']);
  const sha = out.split(/\s+/)[0];
  if (!SHA_RE.test(sha ?? '')) throw new Error(`could not resolve docs main from ${pin.repo}: ${out}`);
  return sha;
}

function ancestry(pin, current, target) {
  const dir = mkdtempSync(join(tmpdir(), 'docs-pin-sync-'));
  try {
    git(['init', '-q'], dir);
    git(['remote', 'add', 'origin', pin.repo], dir);
    // Commit graph only; the docs repo is public and small.
    git(['fetch', '-q', '--filter=tree:0', 'origin', current, target], dir);
    const isAncestor = (a, b) => {
      try {
        execFileSync('git', ['merge-base', '--is-ancestor', a, b], { cwd: dir, stdio: 'ignore' });
        return true;
      } catch (error) {
        if (error.status === 1) return false;
        throw error;
      }
    };
    return { currentIsAncestor: isAncestor(current, target), targetIsAncestor: isAncestor(target, current) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function gateOnDocsCheck(pin, target) {
  if (process.env.DOCS_SKIP_CHECK_GATE === '1') return 'ok';
  const slug = repoSlug(pin.repo);
  const out = execFileSync(
    'gh',
    ['api', `repos/${slug}/commits/${target}/check-runs?per_page=100`, '--jq', '.check_runs'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
  );
  return checkGate(JSON.parse(out));
}

function emit(outputs, summary) {
  console.log(summary);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `${Object.entries(outputs).map(([k, v]) => `${k}=${v}`).join('\n')}\n`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
}

function main(argv) {
  if (argv[0] === '--print-deploy-dispatchable') {
    console.log(deployDispatchable(readFileSync(argv[1], 'utf8')) ? 'true' : 'false');
    return;
  }
  const pinPath = argv[argv.indexOf('--pin') + 1];
  if (!pinPath || argv.indexOf('--pin') < 0) throw new Error('usage: docs-pin-sync.mjs --pin <path> [--dry-run]');
  const dryRun = argv.includes('--dry-run');

  const pin = parsePin(readFileSync(pinPath, 'utf8'));
  const target = resolveTarget(pin);
  const base = { changed: 'false', old_sha: pin.sha, new_sha: target };

  if (target === pin.sha) {
    emit({ ...base, action: 'noop' }, `docs pin already at ${target.slice(0, 12)}; nothing to do.`);
    return;
  }

  const decision = decideBump({ current: pin.sha, target, ...ancestry(pin, pin.sha, target) });
  if (decision.action === 'fail') throw new Error(`${decision.reason} (pin ${pin.sha}, docs main ${target})`);

  const gate = gateOnDocsCheck(pin, target);
  if (gate === 'defer') {
    emit({ ...base, action: 'defer' }, `docs check for ${target.slice(0, 12)} has not passed yet; deferring to the next run.`);
    return;
  }
  if (gate === 'fail') throw new Error(`docs check failed for ${target}; refusing to bump the pin to it.`);

  if (!dryRun) writeFileSync(pinPath, formatPin({ repo: pin.repo, sha: target }));
  emit(
    { ...base, changed: 'true', action: 'bump' },
    `${dryRun ? '[dry-run] would bump' : 'bumped'} docs pin ${pin.sha.slice(0, 12)} -> ${target.slice(0, 12)} (${pinPath}).`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`docs-pin-sync: ${error.message}`);
    process.exit(1);
  }
}
