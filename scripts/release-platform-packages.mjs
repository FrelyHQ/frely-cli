import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

// One npm package per release target: @frelyhq/cli-<target> holds package/frely[.exe] and its .sha256.
// install.sh / install.ps1 and `frely self update` download these tarballs from npmmirror or npmjs when GitHub is unreachable.
export const TARGETS = {
  'darwin-arm64': { os: 'darwin', cpu: 'arm64' },
  'darwin-x64': { os: 'darwin', cpu: 'x64' },
  'linux-arm64': { os: 'linux', cpu: 'arm64', libc: 'glibc' },
  'linux-x64': { os: 'linux', cpu: 'x64', libc: 'glibc' },
  'linux-arm64-musl': { os: 'linux', cpu: 'arm64', libc: 'musl' },
  'linux-x64-musl': { os: 'linux', cpu: 'x64', libc: 'musl' },
  'windows-arm64': { os: 'win32', cpu: 'arm64' },
  'windows-x64': { os: 'win32', cpu: 'x64' },
};

export function platformPackageName(target) { return `@frelyhq/cli-${target}`; }

export function buildPlatformPackages(artifacts, version, output) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$/u.test(version)) throw new Error(`Invalid version: ${version}`);
  const root = resolve(process.cwd(), 'package.json');
  const { license, homepage } = JSON.parse(readFileSync(root, 'utf8'));
  const directories = [];
  for (const [target, platform] of Object.entries(TARGETS)) {
    const windows = target.startsWith('windows');
    const asset = `frely-${target}${windows ? '.exe' : ''}`;
    const binary = windows ? 'frely.exe' : 'frely';
    const directory = join(output, target);
    rmSync(directory, { recursive: true, force: true });
    mkdirSync(directory, { recursive: true });
    copyFileSync(join(artifacts, asset), join(directory, binary));
    const hash = readFileSync(join(artifacts, `${asset}.sha256`), 'utf8').trim().split(/\s+/u)[0];
    if (!/^[0-9a-f]{64}$/iu.test(hash ?? '')) throw new Error(`Invalid checksum for ${asset}`);
    writeFileSync(join(directory, `${binary}.sha256`), `${hash.toLowerCase()}  ${binary}\n`);
    const signature = join(artifacts, `${asset}.sha256.sig`);
    if (existsSync(signature)) copyFileSync(signature, join(directory, `${binary}.sha256.sig`));
    writeFileSync(join(directory, 'package.json'), `${JSON.stringify({
      name: platformPackageName(target), version,
      description: `Frely CLI executable for ${target}. Installed by https://frely.cloud/install.sh; not meant to be required.`,
      license, repository: { type: 'git', url: 'git+https://github.com/FrelyHQ/frely-cli.git' }, homepage,
      os: [platform.os], cpu: [platform.cpu], ...(platform.libc ? { libc: [platform.libc] } : {}),
      files: [binary, `${binary}.sha256`, ...(existsSync(signature) ? [`${binary}.sha256.sig`] : [])],
      preferUnplugged: true,
    }, null, 2)}\n`);
    directories.push(directory);
  }
  return directories;
}

export const APP_PACKAGE = '@frelyhq/cli-app';

/**
 * @frelyhq/cli-app: the application bundle alone (about 2 MB), identical for every target. `frely self update` takes it from npmmirror or npmjs
 * when GitHub is slow or unreachable, instead of the whole executable.
 */
export function buildAppPackage(artifacts, version, output) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$/u.test(version)) throw new Error(`Invalid version: ${version}`);
  const { license, homepage } = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8'));
  const directory = join(output, 'app');
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });
  const hash = readFileSync(join(artifacts, 'frely-app.js.sha256'), 'utf8').trim().split(/\s+/u)[0];
  if (!/^[0-9a-f]{64}$/iu.test(hash ?? '')) throw new Error('Invalid checksum for frely-app.js');
  copyFileSync(join(artifacts, 'frely-app.js'), join(directory, 'frely-app.js'));
  copyFileSync(join(artifacts, 'app-manifest.json'), join(directory, 'app-manifest.json'));
  writeFileSync(join(directory, 'frely-app.js.sha256'), `${hash.toLowerCase()}  frely-app.js\n`);
  const signature = join(artifacts, 'frely-app.js.sha256.sig');
  if (existsSync(signature)) copyFileSync(signature, join(directory, 'frely-app.js.sha256.sig'));
  writeFileSync(join(directory, 'package.json'), `${JSON.stringify({
    name: APP_PACKAGE, version,
    description: 'Frely CLI application bundle, downloaded by `frely self update`; not meant to be required.',
    license, repository: { type: 'git', url: 'git+https://github.com/FrelyHQ/frely-cli.git' }, homepage,
    files: ['frely-app.js', 'app-manifest.json', 'frely-app.js.sha256', ...(existsSync(signature) ? ['frely-app.js.sha256.sig'] : [])],
  }, null, 2)}\n`);
  return directory;
}

function published(name, version) {
  try { return execFileSync('npm', ['view', `${name}@${version}`, 'version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() === version; }
  catch { return false; }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [artifacts, version, ...flags] = process.argv.slice(2);
  if (!artifacts || !version) throw new Error('Usage: release-platform-packages.mjs <artifacts-dir> <version> [--publish]');
  const directories = buildPlatformPackages(resolve(artifacts), version, resolve('platform-packages'));
  const names = Object.keys(TARGETS).map(platformPackageName);
  // The application bundle goes last: a release without it simply has no application-only update.
  if (existsSync(join(resolve(artifacts), 'frely-app.js'))) { directories.push(buildAppPackage(resolve(artifacts), version, resolve('platform-packages'))); names.push(APP_PACKAGE); }
  if (flags.includes('--publish')) {
    const tag = version.includes('-') ? 'next' : 'latest';
    // Re-runs skip packages an earlier attempt already published; a transient registry or signing error gets two more tries.
    // （环境：本地发版, 原因：npm provenance 依赖 CI 的 OIDC，本机无法签名，用 FRELY_RELEASE_NO_PROVENANCE=1 关闭）
    const publishArgs = ['publish', '--access', 'public', ...(process.env.FRELY_RELEASE_NO_PROVENANCE === '1' ? [] : ['--provenance']), '--tag', tag];
    for (const [index, directory] of directories.entries()) {
      const name = names[index];
      if (published(name, version)) { process.stdout.write(`${name}@${version} already published, skipped\n`); continue; }
      for (let attempt = 1; ; attempt++) {
        try { execFileSync('npm', publishArgs, { cwd: directory, stdio: 'inherit' }); break; }
        catch (error) { if (published(name, version)) break; if (attempt >= 3) throw error; }
      }
    }
  } else process.stdout.write(`${directories.join('\n')}\n`);
}
