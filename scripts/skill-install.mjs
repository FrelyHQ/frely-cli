// postinstall: link frely CLI skill to ~/.agents/skills/frely/SKILL.md
// Runs automatically after `npm install -g frely-cli`.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const SKILL_SRC = join(import.meta.dirname, '..', 'skills', 'frely-cli', 'SKILL.md');
const AGENTS_DIR = join(homedir(), '.agents', 'skills', 'frely');
const SKILL_DST = join(AGENTS_DIR, 'SKILL.md');

try {
  // 1. Validate source file
  if (!existsSync(SKILL_SRC)) {
    process.stderr.write(`postinstall: source skill not found at ${SKILL_SRC}\n`);
    process.exit(0); // non-fatal
  }

  // 2. Read source content
  const content = readFileSync(SKILL_SRC, 'utf-8');

  // 3. Create target directory (recursive)
  mkdirSync(AGENTS_DIR, { recursive: true });

  // 4. Write SKILL.md atomically (write to temp, then rename onto the target; only a failed write can leave the temp behind, so clean it up there)
  const tmp = join(AGENTS_DIR, `.SKILL.md.tmp.${Date.now()}`);
  try {
    writeFileSync(tmp, content, 'utf-8');
    renameSync(tmp, SKILL_DST);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }

} catch (err) {
  process.stderr.write(`postinstall: ${err.message}\n`);
  process.exit(0); // non-fatal
}


// Official npm/Bun package installers run the newly installed CLI cleanup.
// Local only: never initiates desktop access and installs no companion;
// computer-use drivers are externally installed and only discovered.
const entry = join(import.meta.dirname, '..', 'dist', 'index.js');
if (existsSync(entry)) {
  const { FRELY_APP_PATH: _explicitBundle, FRELY_NO_APP_OVERLAY: _noOverlay, ...env } = process.env;
  spawnSync(process.execPath, [entry, 'self', 'sync-computer-runtime'], {
    timeout: 90_000, stdio: 'ignore', windowsHide: true, env, cwd: homedir(),
  });
}
