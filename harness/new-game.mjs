import { spawn, spawnSync } from 'node:child_process';
import { closeSync, cpSync, existsSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EYES_MARKER } from './browser.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE = join(ROOT, 'workspace');
const TEMPLATE = join(WORKSPACE, 'game-template');
const VALID_NAME = /^[a-z0-9][a-z0-9-]*$/;
const SKIP_CLONE = new Set(['dist', '.claude', 'node_modules']);
const DEFAULT_PORT = 5173;
const requestedPort = Number(process.env.VITE_PORT ?? DEFAULT_PORT);
const DEV_PORT = Number.isInteger(requestedPort) && requestedPort > 0 ? requestedPort : DEFAULT_PORT;
const DEV_URL = (DEV_PORT === DEFAULT_PORT && process.env.JBCENTRAL_EXPOSED_PORT_URL_5173) || `http://localhost:${String(DEV_PORT)}/`;

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

function fail(message, code = 1) {
  console.error(message);
  process.exit(code);
}

function validateName(name) {
  if (!name || !VALID_NAME.test(name) || name === 'game-template') {
    fail('usage: node harness/new-game.mjs <game-name> (lowercase letters, digits, hyphens; not game-template)');
  }
}

function ensureTemplateClean(allowDirty) {
  if (allowDirty) {
    return;
  }
  const status = spawnSync('git', ['status', '--porcelain', 'workspace/game-template'], { cwd: ROOT, encoding: 'utf8' });
  if (status.status === 0 && status.stdout.trim() !== '') {
    fail(`workspace/game-template has uncommitted changes:\n${status.stdout.trim()}\nRestore it with: git checkout -- workspace/game-template && git clean -fd workspace/game-template (or pass --allow-dirty-template)`, 3);
  }
}

function cloneTemplate(dest) {
  cpSync(TEMPLATE, dest, {
    recursive: true,
    filter: (src) => !SKIP_CLONE.has(src.slice(TEMPLATE.length + 1).split('/')[0]),
  });
}

function eyesMarkerFresh() {
  try {
    const marker = JSON.parse(readFileSync(EYES_MARKER, 'utf8'));
    if (marker?.ready !== true || typeof marker.chromium !== 'string' || !existsSync(marker.chromium)) {
      return false;
    }
    const fromEnv = process.env.CHROMIUM_PATH ?? '';
    return fromEnv === '' || fromEnv === marker.chromium;
  } catch {
    return false;
  }
}

function ensureEyes() {
  if (eyesMarkerFresh()) {
    return { ready: true, status: 'ready (cached)' };
  }
  const r = spawnSync(process.execPath, [join(ROOT, 'harness', 'setup-eyes.mjs')], { cwd: ROOT, encoding: 'utf8' });
  if (r.status !== 0) {
    return { ready: false, status: `not ready (${(r.stderr || r.stdout).trim().slice(0, 120)})` };
  }
  return { ready: true, status: 'ready (initialized)' };
}

function styleSummary(gameDir) {
  const file = join(gameDir, 'STYLE.md');
  if (!existsSync(file)) {
    return null;
  }
  const lines = readFileSync(file, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('---'))
    .slice(0, 6);
  return lines.join(' | ').slice(0, 220);
}

function styleDigest(excludeName) {
  const digest = [];
  for (const entry of readdirSync(WORKSPACE, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'game-template' || entry.name === excludeName) {
      continue;
    }
    const summary = styleSummary(join(WORKSPACE, entry.name));
    if (summary !== null) {
      digest.push(`${entry.name}: ${summary}`);
    }
  }
  return digest.sort();
}

function signalPid(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      void 0;
    }
  }
}

function killPidFile(pidPath) {
  let pid = null;
  try {
    const parsed = Number.parseInt(readFileSync(pidPath, 'utf8').trim(), 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      pid = parsed;
      signalPid(pid, 'SIGTERM');
    }
  } catch {
    void 0;
  }
  rmSync(pidPath, { force: true });
  return pid;
}

function portInUse(port, host) {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once('error', (err) => { resolve(err.code === 'EADDRINUSE'); });
    srv.listen(port, host, () => { srv.close(() => { resolve(false); }); });
  });
}

async function isPortFree(port) {
  const [v4, v6] = await Promise.all([portInUse(port, '127.0.0.1'), portInUse(port, '::1')]);
  return !v4 && !v6;
}

async function reclaimPort(port) {
  const pids = [];
  for (const name of readdirSync('/tmp')) {
    if (name.startsWith('retrovibe-dev-') && name.endsWith('.pid')) {
      const pid = killPidFile(join('/tmp', name));
      if (pid !== null) {
        pids.push(pid);
      }
    }
  }
  for (let i = 0; i < 100; i += 1) {
    if (await isPortFree(port)) {
      return;
    }
    if (i === 50) {
      for (const pid of pids) {
        signalPid(pid, 'SIGKILL');
      }
    }
    await sleep(50);
  }
  fail(`port ${String(port)} is already in use (stop the existing server first)`);
}

function cleanupChild(child, pidPath) {
  if (child.pid !== undefined && child.exitCode === null) {
    signalPid(child.pid, 'SIGTERM');
  }
  rmSync(pidPath, { force: true });
}

async function waitForLog(logPath, child, state, port) {
  const portText = String(port);
  for (let i = 0; i < 300; i += 1) {
    if (state.error !== null) {
      throw new Error(`failed to spawn vite: ${state.error.message}`);
    }
    if (child.exitCode !== null) {
      const out = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
      throw new Error(`vite exited early (${String(child.exitCode)}):\n${out}`);
    }
    if (existsSync(logPath)) {
      const text = readFileSync(logPath, 'utf8');
      if (text.includes('Local') && text.includes(portText)) {
        return;
      }
    }
    await sleep(50);
  }
  throw new Error(`vite did not report ready on ${portText} within 15s (see ${logPath})`);
}

async function startDevServer(name, dest, port) {
  const viteBin = join(ROOT, 'node_modules', '.bin', 'vite');
  if (!existsSync(viteBin)) {
    throw new Error('node_modules/.bin/vite not found — run npm install at repo root');
  }
  const logPath = `/tmp/retrovibe-dev-${name}.log`;
  const pidPath = `/tmp/retrovibe-dev-${name}.pid`;
  const fd = openSync(logPath, 'w');
  const child = spawn(viteBin, [], {
    cwd: dest,
    env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
    stdio: ['ignore', fd, fd],
    detached: true,
  });
  closeSync(fd);
  const state = { error: null };
  child.once('error', (err) => { state.error = err; });
  if (child.pid !== undefined) {
    writeFileSync(pidPath, `${String(child.pid)}\n`);
  }
  try {
    await waitForLog(logPath, child, state, port);
  } catch (err) {
    cleanupChild(child, pidPath);
    throw err;
  }
  child.unref();
  return { pid: child.pid, logPath, pidPath };
}

async function main() {
  const args = process.argv.slice(2);
  const allowDirty = args.includes('--allow-dirty-template');
  const name = args.find((a) => !a.startsWith('--'));
  validateName(name);
  const dest = join(WORKSPACE, name);
  if (existsSync(dest)) {
    fail(`workspace/${name} already exists`, 2);
  }
  ensureTemplateClean(allowDirty);
  const eyes = ensureEyes();
  if (!eyes.ready) {
    console.log(JSON.stringify({ ok: false, game: `workspace/${name}`, eyes: eyes.status }, null, 2));
    process.exit(1);
  }
  await reclaimPort(DEV_PORT);
  cloneTemplate(dest);
  let server;
  try {
    server = await startDevServer(name, dest, DEV_PORT);
  } catch (err) {
    rmSync(dest, { recursive: true, force: true });
    fail(err instanceof Error ? err.message : String(err));
  }
  const digest = styleDigest(name);
  console.log(JSON.stringify({
    ok: true,
    game: `workspace/${name}`,
    url: DEV_URL,
    pid: server.pid,
    eyes: eyes.status,
    styleDigest: digest,
  }, null, 2));
}

await main();
