import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkGate, decideBump, deployDispatchable, formatPin, parsePin, repoSlug } from './docs-pin-sync.mjs';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

test('pin parse/format round-trips and rejects bad SHAs', () => {
  const pin = { repo: 'https://github.com/FrelyHQ/docs.git', sha: A };
  assert.deepEqual(parsePin(formatPin(pin)), pin);
  assert.throws(() => parsePin(JSON.stringify({ repo: pin.repo, sha: 'abc123' })), /full commit SHA/);
  assert.throws(() => parsePin(JSON.stringify({ sha: A })), /repo/);
});

test('bump only fast-forwards; noop, rewind and divergence never bump', () => {
  assert.equal(decideBump({ current: A, target: A, currentIsAncestor: true, targetIsAncestor: true }).action, 'noop');
  assert.equal(decideBump({ current: A, target: B, currentIsAncestor: true, targetIsAncestor: false }).action, 'bump');
  assert.equal(decideBump({ current: A, target: B, currentIsAncestor: false, targetIsAncestor: true }).action, 'fail');
  assert.equal(decideBump({ current: A, target: B, currentIsAncestor: false, targetIsAncestor: false }).action, 'fail');
});

test('docs check gate: success passes, pending/missing defers, failure blocks', () => {
  assert.equal(checkGate([{ name: 'check', status: 'completed', conclusion: 'success', id: 1 }]), 'ok');
  assert.equal(checkGate([{ name: 'check', status: 'in_progress', conclusion: null, id: 1 }]), 'defer');
  assert.equal(checkGate([]), 'defer');
  assert.equal(checkGate([{ name: 'other', status: 'completed', conclusion: 'success', id: 1 }]), 'defer');
  assert.equal(checkGate([{ name: 'check', status: 'completed', conclusion: 'failure', id: 1 }]), 'fail');
  // A re-run supersedes the earlier failed attempt.
  assert.equal(
    checkGate([
      { name: 'check', status: 'completed', conclusion: 'failure', id: 1 },
      { name: 'check', status: 'completed', conclusion: 'success', id: 2 },
    ]),
    'ok',
  );
});

test('deploy dispatchable only when workflow_dispatch has no required inputs', () => {
  // Pre-CD shape: dispatch retries an existing tag, tag input required.
  assert.equal(
    deployDispatchable(
      ['on:', '  push:', "    tags: ['landing/v*']", '  workflow_dispatch:', '    inputs:', '      tag:', '        required: true', '        type: string', 'permissions:', '  contents: read'].join('\n'),
    ),
    false,
  );
  // CD shape: push main + dispatch with no inputs deploys HEAD.
  assert.equal(
    deployDispatchable(['on:', '  push:', '    branches: [main]', '  workflow_dispatch:', 'permissions:', '  contents: read'].join('\n')),
    true,
  );
  // Optional inputs are fine.
  assert.equal(
    deployDispatchable(['on:', '  workflow_dispatch:', '    inputs:', '      tag:', '        required: false', 'jobs:'].join('\n')),
    true,
  );
  // No dispatch trigger at all.
  assert.equal(deployDispatchable(['on:', '  push:', '    branches: [main]'].join('\n')), false);
});

test('repo slug from pin repo URL', () => {
  assert.equal(repoSlug('https://github.com/FrelyHQ/docs.git'), 'FrelyHQ/docs');
  assert.equal(repoSlug('git@github.com:FrelyHQ/docs.git'), 'FrelyHQ/docs');
  assert.throws(() => repoSlug('https://example.com/docs.git'), /slug/);
});
