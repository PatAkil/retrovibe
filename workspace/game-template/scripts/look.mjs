import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { collectErrors, envOr, launchBrowser, waitFrames } from './browser.mjs';

const GAME = basename(join(dirname(fileURLToPath(import.meta.url)), '..'));
const BASE = envOr('LOOK_URL', envOr('SMOKE_URL', 'http://localhost:5173/'));
const SCENES = ['title', 'playing', 'paused', 'gameover', 'win'];
const SCENE_STATES = { title: 'TITLE', playing: 'PLAYING', paused: 'PAUSED', gameover: 'GAME_OVER', win: 'WIN' };
const KEY_NAMES = {
  up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight',
  space: 'Space', esc: 'Escape', escape: 'Escape', enter: 'Enter',
};
const HOOK_ACTIONS = {
  arrowup: 'UP', keyw: 'UP', w: 'UP',
  arrowdown: 'DOWN', keys: 'DOWN', s: 'DOWN',
  arrowleft: 'LEFT', keya: 'LEFT', a: 'LEFT',
  arrowright: 'RIGHT', keyd: 'RIGHT', d: 'RIGHT',
  space: 'A', keyz: 'A', z: 'A',
  keyx: 'B', x: 'B', keyc: 'B', c: 'B',
  keyp: 'PAUSE', p: 'PAUSE', escape: 'PAUSE',
};
const EXIT_UNSUPPORTED = 2;
const PNG_PREFIX = 'data:image/png;base64,';

const { values: opts } = parseArgs({
  options: {
    scene: { type: 'string' },
    scenes: { type: 'string' },
    seed: { type: 'string' },
    keys: { type: 'string', default: '' },
    steps: { type: 'string', default: '30' },
    out: { type: 'string' },
    'no-shot': { type: 'boolean', default: false },
  },
});

const steps = Math.max(0, Math.floor(Number(opts.steps)) || 0);
const keys = opts.keys.split(',').map((k) => k.trim()).filter(Boolean).map((k) => KEY_NAMES[k.toLowerCase()] ?? k);

function seedFor(scene) {
  return opts.seed ?? (scene === undefined ? undefined : '1');
}

function emit(result, code) {
  console.log(JSON.stringify(result));
  process.exitCode = code;
}

function parseSceneSpec(raw) {
  if (raw === undefined) {
    return { scene: undefined, query: '' };
  }
  const idx = raw.indexOf('?');
  if (idx === -1) {
    return { scene: raw, query: '' };
  }
  return { scene: raw.slice(0, idx), query: raw.slice(idx + 1) };
}

function pageUrl(spec, seed) {
  const url = new URL(BASE);
  if (seed !== undefined) {
    url.searchParams.set('seed', seed);
  }
  if (spec.scene !== undefined) {
    url.searchParams.set('scene', spec.scene);
  }
  if (spec.query !== '') {
    for (const [k, v] of new URLSearchParams(spec.query)) {
      url.searchParams.set(k, v);
    }
  }
  if (seed !== undefined || spec.scene !== undefined) {
    url.searchParams.set('hold', '1');
  }
  return url.href;
}

function querySlug(query) {
  if (query === '') {
    return '';
  }
  return `-${query.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
}

function shotPath(spec, seed, multi) {
  if (!multi && opts.out !== undefined) {
    return opts.out;
  }
  const name = `${spec.scene ?? 'title'}${querySlug(spec.query)}-s${seed ?? 'r'}.png`;
  const artifacts = envOr('AIR_ARTIFACTS_DIR', '');
  const dir = artifacts === '' ? join('/tmp/retrovibe-look', GAME) : join(artifacts, 'look', GAME);
  return join(dir, name);
}

async function advance(page, hooked, ticks) {
  if (ticks <= 0) {
    return;
  }
  if (hooked) {
    await page.evaluate((n) => window.__retrovibe.step(n), ticks);
  } else {
    await waitFrames(page, ticks);
  }
}

async function pressKey(page, hooked, key) {
  const action = HOOK_ACTIONS[key.toLowerCase()];
  if (hooked && action !== undefined) {
    await page.evaluate((a) => window.__retrovibe.press(a), action);
  } else {
    await page.keyboard.press(key);
  }
  await advance(page, hooked, Math.max(steps, 1));
}

function readHook(page) {
  return page.evaluate(() => {
    const hook = window.__retrovibe;
    if (typeof hook?.state !== 'function') {
      return { hooked: false, canReset: false, unsupported: [] };
    }
    return {
      hooked: true,
      canReset: typeof hook.resetScene === 'function',
      unsupported: Array.isArray(hook.unsupported) ? hook.unsupported.map(String) : [],
    };
  });
}

function sceneMismatch(scene, state) {
  if (scene === undefined || typeof state?.scene !== 'string') {
    return null;
  }
  const want = SCENE_STATES[scene];
  return state.scene.toUpperCase() === want ? null : `asked for scene ${scene} but the hook reports ${state.scene}`;
}

async function drive(page, scene, hooked, errors) {
  if (!hooked && scene !== undefined && scene !== 'title') {
    errors.push(`--scene ${scene} needs the dev hook, but the page has no window.__retrovibe`);
    return null;
  }
  for (const key of keys) {
    await pressKey(page, hooked, key);
  }
  if (keys.length === 0) {
    await advance(page, hooked, steps);
  }
  if (!hooked) {
    return null;
  }
  const state = await page.evaluate(() => JSON.parse(JSON.stringify(window.__retrovibe.state() ?? null)));
  const mismatch = keys.length === 0 ? sceneMismatch(scene, state) : null;
  if (mismatch !== null) {
    errors.push(mismatch);
  }
  return state;
}

async function capture(page, canvas, ctx) {
  if (opts['no-shot'] || !canvas) {
    return null;
  }
  const path = shotPath(ctx.spec, ctx.seed, ctx.multi);
  mkdirSync(dirname(path), { recursive: true });
  const dataUrl = await page.evaluate(() => {
    const el = document.querySelector('canvas');
    return typeof el?.toDataURL === 'function' ? el.toDataURL('image/png') : '';
  }).catch(() => '');
  if (dataUrl.startsWith(PNG_PREFIX)) {
    writeFileSync(path, Buffer.from(dataUrl.slice(PNG_PREFIX.length), 'base64'));
    return path;
  }
  await canvas.screenshot({ path });
  return path;
}

function labelFor(spec) {
  return spec.query === '' ? spec.scene : `${spec.scene}?${spec.query}`;
}

async function captureSceneOnLoadedPage(page, canvas, hook, ctx) {
  const base = ctx.multi ? { scene: labelFor(ctx.spec) } : {};
  const result = { ...base, ok: false, state: null, errors: ctx.errors, shot: null };
  if (ctx.spec.scene !== undefined && hook.unsupported.includes(ctx.spec.scene)) {
    return { ...result, unsupported: true };
  }
  result.state = await drive(page, ctx.spec.scene, hook.hooked, ctx.errors);
  result.shot = await capture(page, canvas, ctx);
  result.ok = ctx.errors.length === 0;
  return result;
}

async function lookOnPage(page, ctx) {
  const base = ctx.multi ? { scene: labelFor(ctx.spec) } : {};
  const result = { ...base, ok: false, state: null, errors: ctx.errors, shot: null };
  await page.goto(pageUrl(ctx.spec, ctx.seed), { waitUntil: 'domcontentloaded', timeout: 15000 });
  const canvas = await page.waitForSelector('canvas', { state: 'attached', timeout: 8000 }).catch(() => null);
  if (!canvas) {
    ctx.errors.push('no live <canvas> after module ran');
    return result;
  }
  const hook = await readHook(page);
  return captureSceneOnLoadedPage(page, canvas, hook, ctx);
}

async function runScene(browser, spec, multi) {
  const errors = [];
  const seed = seedFor(spec.scene);
  let page;
  try {
    page = await browser.newPage();
    collectErrors(page, errors);
    return await lookOnPage(page, { spec, seed, multi, errors });
  } catch (e) {
    errors.push(`look: ${e.message.split('\n')[0]}`);
    return { ...(multi ? { scene: labelFor(spec) } : {}), ok: false, state: null, errors, shot: null };
  } finally {
    await page?.close().catch(() => undefined);
  }
}

async function runFirstScene(session, spec) {
  const { page, canvas, hook, errors } = session;
  const seed = seedFor(spec.scene);
  const errStart = errors.length;
  try {
    const result = await captureSceneOnLoadedPage(page, canvas, hook, { spec, seed, multi: true, errors: [...errors] });
    const added = errors.slice(errStart);
    if (added.length > 0) {
      result.errors.push(...added);
      result.ok = false;
    }
    return result;
  } catch (e) {
    return { scene: labelFor(spec), ok: false, state: null, errors: [...errors, `look: ${e.message.split('\n')[0]}`], shot: null };
  }
}

async function runResetScene(session, spec) {
  const { page, canvas, hook, errors } = session;
  const seed = seedFor(spec.scene);
  if (hook.unsupported.includes(spec.scene)) {
    return { scene: labelFor(spec), ok: false, state: null, errors: [], shot: null, unsupported: true };
  }
  const errStart = errors.length;
  try {
    await page.evaluate(({ s, n }) => window.__retrovibe.resetScene(s, n), { s: spec.scene, n: Number(seed ?? 1) });
    const result = await captureSceneOnLoadedPage(page, canvas, hook, { spec, seed, multi: true, errors: [] });
    const added = errors.slice(errStart);
    if (added.length > 0) {
      result.errors.push(...added);
      result.ok = false;
    }
    return result;
  } catch (e) {
    const sceneErrors = [...errors.slice(errStart), `look: ${e.message.split('\n')[0]}`];
    return { scene: labelFor(spec), ok: false, state: null, errors: sceneErrors, shot: null };
  }
}

async function runReusedPage(browser, specs) {
  const [first, ...rest] = specs;
  const page = await browser.newPage();
  const errors = [];
  collectErrors(page, errors);
  try {
    const firstSeed = seedFor(first.scene);
    await page.goto(pageUrl(first, firstSeed), { waitUntil: 'domcontentloaded', timeout: 15000 });
    const canvas = await page.waitForSelector('canvas', { state: 'attached', timeout: 8000 }).catch(() => null);
    if (!canvas) {
      errors.push('no live <canvas> after module ran');
      return specs.map((spec) => ({ scene: labelFor(spec), ok: false, state: null, errors: [...errors], shot: null }));
    }
    const hook = await readHook(page);
    const session = { page, canvas, hook, errors };
    const results = [await runFirstScene(session, first)];
    if (!hook.canReset) {
      const remaining = await Promise.all(rest.map((spec) => runScene(browser, spec, true)));
      return [...results, ...remaining];
    }
    for (const spec of rest) {
      results.push(await runResetScene(session, spec));
    }
    return results;
  } finally {
    await page.close().catch(() => undefined);
  }
}

function isPassed(result) {
  return result.ok || (result.unsupported === true && result.errors.length === 0);
}

async function runMulti() {
  const specs = opts.scenes.split(',').map((s) => s.trim()).filter(Boolean).map(parseSceneSpec);
  const bad = specs.filter((s) => !SCENES.includes(s.scene)).map((s) => s.scene);
  if (specs.length === 0 || bad.length > 0) {
    const msg = specs.length === 0 ? '--scenes requires at least one scene' : `unknown --scenes "${bad.join(', ')}" (known: ${SCENES.join(', ')})`;
    emit({ ok: false, state: null, errors: [msg], shot: null }, 1);
    return;
  }
  let browser;
  try {
    browser = await launchBrowser();
    const allPlain = specs.every((s) => s.query === '');
    const results = allPlain
      ? await runReusedPage(browser, specs)
      : await Promise.all(specs.map((spec) => runScene(browser, spec, true)));
    for (const r of results) {
      console.log(JSON.stringify(r));
    }
    process.exitCode = results.every(isPassed) ? 0 : 1;
  } catch (e) {
    emit({ ok: false, state: null, errors: [`look: ${e.message.split('\n')[0]}`], shot: null }, 1);
  } finally {
    await browser?.close();
  }
}

async function runSingle() {
  const spec = parseSceneSpec(opts.scene);
  if (spec.scene !== undefined && !SCENES.includes(spec.scene)) {
    emit({ ok: false, state: null, errors: [`unknown --scene "${spec.scene}" (known: ${SCENES.join(', ')})`], shot: null }, 1);
    return;
  }
  let browser;
  let result = { ok: false, state: null, errors: [], shot: null };
  try {
    browser = await launchBrowser();
    result = await runScene(browser, spec, false);
  } catch (e) {
    result.errors.push(`look: ${e.message.split('\n')[0]}`);
  } finally {
    await browser?.close();
  }
  emit(result, result.unsupported === true && result.errors.length === 0 ? EXIT_UNSUPPORTED : Number(!result.ok));
}

async function main() {
  if (opts.scenes !== undefined) {
    await runMulti();
    return;
  }
  await runSingle();
}

await main();
