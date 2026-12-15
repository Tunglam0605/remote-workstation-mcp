#!/usr/bin/env node
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { compareSemver, isPatchUpgrade, normalizeVersion, parseSemver } from './lib/semver.mjs';
import { fetchReleaseAsset, verifySha256 } from './lib/release-download.mjs';
import { activeWorkSessionInterlocks, withLifecycleLock, assertIdle, switchRuntime, managedPort, waitForVersion, verifyInstalledCli, validateSlot } from './lib/linux-lifecycle.mjs';

const exec = promisify(execFile);
const home = os.homedir();
const dataHome = process.env.RWMCP_HOME ?? path.join(home, '.local/share/remote-workstation-mcp');
const configHome = process.env.RWMCP_CONFIG_HOME ?? path.join(home, '.config/remote-workstation-mcp');
const repository = process.env.RWMCP_UPDATE_REPO ?? 'Tunglam0605/remote-workstation-mcp';
const checkOnly = process.argv.includes('--check');
const scheduled = process.argv.includes('--scheduled');
const updateMode = process.env.RWMCP_UPDATE_MODE ?? 'notify';
const validModes = new Set(['off', 'notify', 'auto_patch', 'auto']);

async function resolveNpmExecutable() {
  const name = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const candidates = [
    path.join(path.dirname(process.execPath), name),
    path.join(home, '.local', 'bin', name)
  ];
  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {}
  }
  return name;
}
if (!validModes.has(updateMode)) throw new Error(`Invalid RWMCP_UPDATE_MODE '${updateMode}'.`);
if (scheduled && updateMode === 'off') process.exit(0);

async function readInstalledVersion() {
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(dataHome, 'current', 'package.json'), 'utf8'));
    return String(pkg.version);
  } catch {
    return undefined;
  }
}

async function latestRelease() {
  const response = await fetch(`https://api.github.com/repos/${repository}/releases/latest`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'remote-workstation-mcp-updater' },
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw new Error(`GitHub releases API returned HTTP ${response.status}`);
  return response.json();
}

function scheduledMayApply(installed, latest) {
  if (!scheduled) return true;
  if (updateMode === 'auto') return true;
  if (updateMode !== 'auto_patch' || !installed) return false;
  return isPatchUpgrade(installed, latest);
}

async function exists(target) {
  try { await fs.access(target); return true; } catch { return false; }
}

async function managedServiceName() {
  const direct = path.join(home, '.config/systemd/user/remote-workstation-mcp-openai.service');
  return await exists(direct) ? 'remote-workstation-mcp-openai.service' : 'remote-workstation-mcp.service';
}

function linuxUserSystemdEnv() {
  const env = { ...process.env };
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  const runtimeDir = env.XDG_RUNTIME_DIR || (uid !== undefined ? `/run/user/${uid}` : undefined);
  if (runtimeDir) {
    env.XDG_RUNTIME_DIR = runtimeDir;
    env.DBUS_SESSION_BUS_ADDRESS ||= `unix:path=${runtimeDir}/bus`;
  }
  return env;
}

async function restartService() {
  const service = await managedServiceName();
  try {
    await exec('systemctl', ['--user', 'restart', service], { env: linuxUserSystemdEnv(), timeout: 30000 });
  } catch (error) {
    throw new Error(`Failed to restart ${service}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const installed = await readInstalledVersion();
const release = await latestRelease();
const latest = normalizeVersion(release.tag_name);
if (!parseSemver(latest)||!/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?$/.test(latest)) throw new Error(`Latest GitHub release tag '${release.tag_name}' is not a supported semantic version.`);

let comparison;
if (installed !== undefined) {
  if (!parseSemver(installed)) throw new Error(`Installed version '${installed}' is not a supported semantic version.`);
  comparison = compareSemver(latest, installed);
}
const updateAvailable = installed === undefined || comparison > 0;
const installedIsNewer = comparison !== undefined && comparison < 0;
const installedParts = installed ? parseSemver(installed) : undefined;
const latestParts = parseSemver(latest);
const updateKind = updateAvailable && installedParts && latestParts
  ? latestParts.major !== installedParts.major ? 'major'
    : latestParts.minor !== installedParts.minor ? 'minor'
      : 'patch'
  : undefined;
const automaticInstallAllowed = Boolean(
  scheduled && updateMode === 'auto_patch' && installed && isPatchUpgrade(installed, latest)
) || Boolean(scheduled && updateMode === 'auto');

console.log(JSON.stringify({
  installed,
  latest,
  release: release.html_url,
  updateAvailable,
  installedIsNewer,
  updateKind,
  automaticPolicy: 'patch',
  automaticInstallAllowed,
  mode: updateMode,
  scheduled
}, null, 2));

// Never downgrade automatically or manually. A downgrade must be an explicit rollback to a locally retained version slot.
if (checkOnly || !updateAvailable || installedIsNewer || !scheduledMayApply(installed, latest)) process.exit(0);

const activeInterlocks = await activeWorkSessionInterlocks(configHome);
if (activeInterlocks.length > 0) {
  const message = `NODE_BUSY: ${activeInterlocks.length} active Work Session workflow interlock(s) prevent runtime update.`;
  if (scheduled) {
    console.log(JSON.stringify({ updateDeferred: true, reason: 'NODE_BUSY', activeWorkSessionInterlocks: activeInterlocks.length }, null, 2));
    process.exit(0);
  }
  throw new Error(message);
}

const tgzAsset = release.assets.find(asset => asset.name === `remote-workstation-mcp-v${latest}.tgz`);
const sumsAsset = release.assets.find(asset => asset.name === 'SHA256SUMS.txt');
if (!tgzAsset || !sumsAsset) throw new Error('Release is missing the package or SHA256SUMS.txt asset.');

const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'rwmcp-update-'));
try {
  const tgzPath = path.join(temp, tgzAsset.name);
  const sumsPath = path.join(temp, 'SHA256SUMS.txt');
  const archive = await fetchReleaseAsset(tgzAsset);
  const sumsBuffer = await fetchReleaseAsset(sumsAsset);
  await fs.writeFile(tgzPath, archive, { mode: 0o600 });
  await fs.writeFile(sumsPath, sumsBuffer, { mode: 0o600 });
  const sums = sumsBuffer.toString('utf8');
  const expectedLine = sums.split(/\r?\n/).find(line => line.trim().endsWith(`  ${tgzAsset.name}`) || line.trim().endsWith(` *${tgzAsset.name}`));
  if (!expectedLine) throw new Error('Package checksum is missing from SHA256SUMS.txt.');
  const expected = expectedLine.trim().split(/\s+/)[0].toLowerCase();
  verifySha256(archive, expected);

  await withLifecycleLock(dataHome,async()=>{
    await assertIdle(configHome);
    const actual=await readInstalledVersion();
    if(!actual||actual!==installed||compareSemver(latest,actual)<=0)throw new Error('Installed version changed or missing; refresh update plan.');
    const versionDir=path.join(dataHome,'versions',latest);
    // Never overwrite an existing version, including the previous rollback slot.
    await fs.mkdir(path.dirname(versionDir),{recursive:true});
    await fs.mkdir(versionDir,{mode:0o700});
    try {
      await exec('tar',['-xzf',tgzPath,'--strip-components=1','-C',versionDir]);
      const npm = await resolveNpmExecutable();
      const npmEnv = {
        ...process.env,
        PATH: [path.dirname(process.execPath), process.env.PATH].filter(Boolean).join(path.delimiter)
      };
      if(await exists(path.join(versionDir,'npm-shrinkwrap.json'))){
        await exec(npm, ['ci','--omit=dev','--no-audit','--no-fund','--ignore-scripts'],{ cwd: versionDir, env: npmEnv });
      }else{
        await exec(npm, ['install','--omit=dev','--no-audit','--no-fund','--ignore-scripts'],{ cwd: versionDir, env: npmEnv });
      }
      await validateSlot(dataHome,versionDir);
      await verifyInstalledCli(versionDir,latest);
    } catch(error) {
      // Only the directory created by this transaction is removed.
      await fs.rm(versionDir,{recursive:true,force:true});
      throw error;
    }
    const port=await managedPort(configHome);
    await switchRuntime({dataHome,configHome,target:versionDir,restart:restartService,health:v=>waitForVersion(port,v)});
    console.log('Upgrade successful: '+installed+' -> '+latest);
  });
} finally {
  await fs.rm(temp, { recursive: true, force: true });
}
