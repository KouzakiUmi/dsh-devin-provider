import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { cliCatalog, cliIdentity, cliModels, cliPath, DevinCliError, homeFor, readCliCredentials, readsHome, runCLI } from '../src/cli.mjs';

// All credentials, outputs and filesystem locations in this file are synthetic. No Devin process or network is used.
const marker = 'test-private-marker';
const sensitive = `Bearer cog_${marker} devin-session-token$${marker} jwt.${marker}.sig\nhttps://private.invalid/?token=${marker} /users/${marker}/login`;
const authArgs = ['auth', 'status', '--process-model', 'in-process'];
const modelArgs = ['models', 'list', '--format', 'json', '--process-model', 'in-process'];
const models = JSON.stringify({ families: [{ family_uid: 'demo', family_label: '模型', variants: [{ model_uid: 'demo-high', label: '高' }] }] });

function fake({ out = '', err = '', code = 0, terminatedBy = null, inspect } = {}) {
  return {
    executable: process.execPath,
    spawnImpl(path, args, options) {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      inspect?.(child, args, options, path);
      queueMicrotask(() => {
        for (const chunk of Array.isArray(out) ? out : [out]) child.stdout.write(chunk);
        for (const chunk of Array.isArray(err) ? err : [err]) child.stderr.write(chunk);
        child.stdout.end(); child.stderr.end();
        if (code !== undefined) child.emit('close', code, terminatedBy);
      });
      return child;
    }
  };
}

function safeFailure(promise, code, exitCode) {
  return assert.rejects(promise, (err) => {
    assert.ok(err instanceof DevinCliError);
    assert.equal(err.code, code);
    assert.equal(err.exitCode, exitCode);
    assert.equal(err.cause, undefined);
    assert.ok(err.message.length < 160);
    assert.doesNotMatch(`${err.message}\n${err.stack}\n${JSON.stringify(err)}`, /test-private-marker|private\.invalid|devin-session-token\$|\/users\/|\x1b/);
    if (exitCode !== null) assert.ok(err.message.includes(`退出码 ${exitCode}`));
    return true;
  });
}

async function sandbox(t) {
  const dir = await mkdtemp(join(tmpdir(), 'devin-cli-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function usingEnv(t, values) {
  for (const [key, val] of Object.entries(values)) {
    const before = process.env[key];
    process.env[key] = val;
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
  }
}

test('offline 3000.16.16 diagnostics: stderr and exit code beat partial JSON; diagnostics never echo streams', async () => {
  for (const [err, code, type] of [
    ['Error: Not logged in. Run `devin auth login` to authenticate.', 1, 'CLI_NOT_LOGGED_IN'],
    ['Error: CLI access is disabled for this user - ask your admin for access', 1, 'CLI_PERMISSION'],
    ['HTTP status: 403', 7, 'CLI_PERMISSION'], ['No models found.', 4, 'CLI_NO_CATALOG'],
    ['Operation timed out', 3, 'CLI_TIMEOUT'], ['opaque response', 19, 'CLI_FAILED']
  ]) {
    const reply = () => fake({ out: models, err: `\x1b[31m${err}\x1b[0m\n${sensitive}`, code });
    await safeFailure(cliCatalog(null, reply()), type, code);
    await safeFailure(cliModels(null, reply()), type, code);
  }
  const opts = fake({ err: 'x'.repeat(128 * 1024) + '\nError: Not logged in.\n' + sensitive, code: 23 });
  await safeFailure(runCLI(null, modelArgs, opts), 'CLI_FAILED', 23); // Beyond the bounded stderr excerpt.
  assert.deepEqual(await runCLI(null, modelArgs, fake({ out: 'ok', err: sensitive })), { out: 'ok', code: 0 });
});

test('catalog success preserves arrays and UTF-8 split across chunks, including an explicitly empty catalog', async () => {
  const inspect = (_, args) => assert.deepEqual(args, modelArgs);
  const json = Buffer.from(models);
  const cut = json.indexOf(Buffer.from('模')) + 1;
  const catalog = await cliCatalog(null, fake({ out: [json.subarray(0, cut), json.subarray(cut)], inspect }));
  assert.equal(catalog.catalogVersion, 2);
  assert.equal(catalog.families[0].label, '模型');
  assert.equal(catalog.families[0].models[0].id, 'demo-high');
  assert.deepEqual(await cliModels(null, fake({ out: models, inspect })), catalog.families);
  assert.deepEqual(await cliModels(null, fake({ out: '{"families":[]}' })), []);
  const onlyRouter = await cliCatalog(null, fake({ out: JSON.stringify({ families: [
    { family_uid: 'adaptive', variants: [{ model_uid: 'account-specific-router' }] }
  ] }) }));
  assert.deepEqual(onlyRouter.families, []);
  assert.equal(onlyRouter.adaptive.routerUid, 'account-specific-router');
  await safeFailure(cliCatalog(null, fake({ out: ' \n' })), 'CLI_NO_CATALOG', 0);
  for (const out of [sensitive, '{"families":{}}', '{"message":"unknown"}']) {
    await safeFailure(cliCatalog(null, fake({ out })), 'CLI_PARSE', 0);
  }
});

test('auth status distinguishes signed out, confirmed identity, failure and a mismatched data home', async (t) => {
  const home = await sandbox(t);
  const file = join(home, 'devin', 'credentials.toml');
  const other = `${home}-other` + file.slice(home.length);
  const inspect = (_, args) => assert.deepEqual(args, authArgs);
  const loggedIn = 'Logged in\n  Email: a@example.test\n  Tier: Pro\n  Team ID: team-demo';
  const expected = { user: 'a@example.test', plan: 'Pro', teamId: 'team-demo' };
  for (const label of ['File', 'Credentials path']) {
    assert.deepEqual(await cliIdentity(home, fake({ out: `${loggedIn}\r\n  ${label}: ${file}`, inspect })), expected);
    await safeFailure(cliIdentity(home, fake({ out: `${loggedIn}\n${label}: ${other}` })), 'CLI_HOME_MISMATCH', 0);
  }
  assert.deepEqual(await cliIdentity(home, fake({ out: 'Logged in\nName: 演示\nPlan: Free' })), { user: '演示', plan: 'Free' });
  const signedOut = 'Not logged in.\n';
  assert.equal(await cliIdentity(home, fake({ out: `${signedOut}  Credentials path: ${file}\nRun \`devin auth login\` to authenticate.` })), null);
  assert.equal(await cliIdentity(home, fake({ err: `Error: Invalid token\n${sensitive}`, code: 1 })), null);
  await safeFailure(cliIdentity(home, fake({ out: `${signedOut}File: ${file}\nCredentials path: ${other}` })), 'CLI_HOME_MISMATCH', 0);
  await safeFailure(cliIdentity(home, fake({ err: `${signedOut}File: ${other}`, code: 1 })), 'CLI_HOME_MISMATCH', 1);
  await safeFailure(cliIdentity(home, fake({ out: loggedIn, err: 'Error: Invalid token', code: 1 })), 'CLI_PARSE', 1);
  await safeFailure(cliIdentity(home, fake({ out: loggedIn, err: sensitive, code: 8 })), 'CLI_FAILED', 8);
  await safeFailure(cliIdentity(home, fake({ out: sensitive })), 'CLI_PARSE', 0);
  await safeFailure(cliIdentity(home, fake({ out: signedOut, err: 'permission denied', code: 1 })), 'CLI_PERMISSION', 1);
  await safeFailure(cliIdentity(home, fake({ code: null, terminatedBy: 'SIGTERM', err: signedOut })), 'CLI_INTERRUPTED', null);
  assert.equal(readsHome('File: relative/path', home), false);
  assert.equal(readsHome('Credentials path:  ', home), false);
  if (process.platform !== 'win32') {
    const outside = await sandbox(t);
    await symlink(outside, join(home, 'via-link'), 'dir');
    assert.equal(readsHome(`File: ${join(home, 'via-link', 'missing.toml')}`, home), false);
  }
});

test('pre-aborted, in-flight and spawn-race cancellation always beat a late or absent exit; timeout is independent', async () => {
  const ctrl = new AbortController();
  ctrl.abort(sensitive);
  let spawned = 0;
  await safeFailure(cliIdentity(null, { executable: process.execPath, signal: ctrl.signal, spawnImpl: () => { spawned++; } }), 'CLI_CANCELLED', null);
  assert.equal(spawned, 0);
  for (const kind of ['during-spawn', 'after-spawn', 'timeout']) {
    const ac = new AbortController();
    const kills = [];
    // No close event at all until after the promise has settled. No dependency on a process cooperating.
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = (sig) => { kills.push(sig); return true; };
    const pending = cliModels(null, { executable: process.execPath, signal: ac.signal, timeoutMs: kind === 'timeout' ? 10 : 1000,
      spawnImpl() { if (kind === 'during-spawn') ac.abort(sensitive); return child; } });
    if (kind === 'after-spawn') ac.abort(sensitive);
    await safeFailure(pending, kind === 'timeout' ? 'CLI_TIMEOUT' : 'CLI_CANCELLED', null);
    assert.deepEqual(kills, ['SIGKILL']);
    assert.ok(child.stdout.destroyed && child.stderr.destroyed);
    child.emit('close', 0, null); child.emit('error', new Error(sensitive)); ac.abort();
    assert.deepEqual(kills, ['SIGKILL']);
  }
});

test('spawn errors, oversized stdout and signal termination cannot surface raw OS/CLI errors', async () => {
  for (const [osCode, code] of [['ENOENT', 'CLI_NOT_FOUND'], ['EACCES', 'CLI_PERMISSION'], ['OTHER', 'CLI_FAILED']]) {
    const err = Object.assign(new Error(sensitive), { code: osCode });
    await safeFailure(cliModels(null, { executable: process.execPath, spawnImpl() { throw err; } }), code, null);
    await safeFailure(cliModels(null, fake({ inspect: (child) => queueMicrotask(() => child.emit('error', err)) })), code, null);
  }
  await safeFailure(cliCatalog(null, fake({ out: Buffer.alloc(8 * 1024 * 1024 + 1) })), 'CLI_OUTPUT_LIMIT', null);
  await safeFailure(cliIdentity(null, fake({ out: Buffer.alloc(64 * 1024 + 1) })), 'CLI_OUTPUT_LIMIT', null);
});

test('selected cache supplies the only account to an isolated process; the original CLI login is read-only', async (t) => {
  const dir = await sandbox(t);
  const original = join(dir, 'user-home');
  const login = join(original, 'devin', 'credentials.toml');
  await mkdir(join(original, 'devin'), { recursive: true });
  const originalText = 'windsurf_api_key = "cog_other"\napi_server_url = "https://original.invalid/"\n';
  await writeFile(login, originalText);
  usingEnv(t, { XDG_DATA_HOME: original, APPDATA: original, HOME: original, USERPROFILE: original, XDG_CONFIG_HOME: original,
    WINDSURF_API_KEY: 'env-other', WINDSURF_API_SERVER_URL: 'https://other.invalid', DEVIN_API_TOKEN: 'env-other',
    DEVIN_API_KEY: 'env-other', CODEIUM_API_KEY: 'env-other', devenv_secret: marker, Codeium_Account: marker });
  const home = await homeFor('cog_selected', 'https://selected.invalid', join(dir, 'cache'));
  assert.deepEqual(await readCliCredentials(), { key: 'cog_other', server: 'https://original.invalid' });
  assert.deepEqual(await readCliCredentials(join(home, 'devin', 'credentials.toml')), { key: 'cog_selected', server: 'https://selected.invalid' });
  const opts = fake({ out: models, inspect(_, args, options, path) {
    assert.deepEqual(args, modelArgs);
    assert.equal(path, resolve(process.execPath));
    assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
    assert.equal(options.cwd, home);
    for (const k of ['HOME', 'USERPROFILE', 'XDG_DATA_HOME', 'APPDATA', 'LOCALAPPDATA']) assert.equal(options.env[k], home);
    assert.equal(options.env.XDG_CONFIG_HOME, join(home, '.config'));
    assert.ok(!Object.keys(options.env).some((k) => /^(?:devin|windsurf|codeium|devenv_secret)/i.test(k)));
  } });
  await runCLI(home, modelArgs, opts);
  // Native child-process smoke test; only the Node executable is invoked, using the synthetic home and non-networking code.
  if (!process.versions.electron) { // An Electron exe without ELECTRON_RUN_AS_NODE would launch the shell, not Node.
    const actual = await runCLI(home, ['-e', 'process.stderr.write("test-private-marker"); process.stdout.write(process.env.WINDSURF_API_KEY ?? "isolated")'], { executable: process.execPath });
    assert.deepEqual(actual, { out: 'isolated', code: 0 });
  }
  assert.equal(await readFile(login, 'utf8'), originalText);
  await safeFailure(readCliCredentials(join(original, marker)), 'CLI_CREDENTIALS_NOT_FOUND', null);
});

test('credential cache uses separate private directories, rejects unsafe paths, and never writes through an existing link', async (t) => {
  const dir = await sandbox(t);
  const cache = join(dir, 'cache');
  const server = 'https://a.invalid';
  const key = 'cog_selected';
  const home = await homeFor(key, server, cache);
  assert.notEqual(await homeFor(key, 'https://b.invalid', cache), home);
  assert.notEqual(await homeFor('another', server, cache), home);
  const data = join(home, 'devin');
  const file = join(data, 'credentials.toml');
  await Promise.all([homeFor(key, server, cache), homeFor(key, server, cache)]);
  assert.deepEqual(await readdir(data), ['credentials.toml']);
  assert.deepEqual(await readCliCredentials(file), { key, server });
  await safeFailure(homeFor(`invalid\n${sensitive}`, server, cache), 'CLI_CACHE', null);
  if (process.platform === 'win32') return; // File mode and arbitrary symlink creation have POSIX-only semantics.
  for (const sub of [cache, home, data]) assert.equal((await stat(sub)).mode & 0o777, 0o700);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const original = join(dir, 'original-login');
  await writeFile(original, marker, { mode: 0o600 });
  await rm(file);
  await symlink(original, file);
  await homeFor(key, server, cache);
  assert.equal(await readFile(original, 'utf8'), marker);
  assert.deepEqual(await readCliCredentials(file), { key, server });
  await chmod(data, 0o755);
  await safeFailure(homeFor(key, server, cache), 'CLI_CACHE', null);
  await rename(data, join(home, 'saved-data'));
  await symlink(dir, data, 'dir');
  await safeFailure(homeFor(key, server, cache), 'CLI_CACHE', null);
  assert.equal(await readFile(original, 'utf8'), marker);
});

test('an explicit CLI path never falls back or opens the Desktop launcher', async (t) => {
  const dir = await sandbox(t);
  const cli = join(dir, process.platform === 'win32' ? 'devin.exe' : 'devin');
  const desktop = join(dir, 'devin-desktop.exe');
  await writeFile(cli, ''); await writeFile(desktop, '');
  usingEnv(t, { PATH: dir });
  assert.equal(cliPath(cli), cli);
  assert.equal(cliPath(desktop), '');
  assert.equal(cliPath(join(dir, 'missing')), '');
  await safeFailure(runCLI(null, modelArgs, { executable: desktop }), 'CLI_NOT_FOUND', null);
});
