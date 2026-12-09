import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DEFAULT_SERVER } from './pb.mjs';
import { CATALOG_VERSION, parseCliCatalog } from './catalog.mjs';

const messages = {
  CLI_NOT_FOUND: '未找到 devin CLI 可执行文件；请指定 devin，而不是 devin-desktop 启动器',
  CLI_NOT_LOGGED_IN: 'Devin CLI 未登录或凭据已失效，请检查所选账号的登录状态',
  CLI_PERMISSION: 'Devin CLI 权限不足，请检查本机访问权限或联系管理员确认已为此账号开放 CLI',
  CLI_NO_CATALOG: 'Devin CLI 未返回模型目录，不能据此判断账号没有可用模型',
  CLI_PARSE: '无法解析 Devin CLI 返回的数据，请检查 CLI 版本',
  CLI_HOME_MISMATCH: 'Devin CLI 报告的登录文件与所选账号的隔离目录不符，已忽略该结果',
  CLI_TIMEOUT: 'Devin CLI 调用超时',
  CLI_CANCELLED: 'Devin CLI 调用已取消',
  CLI_INTERRUPTED: 'Devin CLI 进程意外终止',
  CLI_OUTPUT_LIMIT: 'Devin CLI 输出超过大小上限，已放弃读取',
  CLI_CACHE: '无法安全地准备 Devin CLI 隔离凭据目录',
  CLI_CREDENTIALS_NOT_FOUND: '未找到本机 devin CLI 登录文件，请先运行 devin auth login',
  CLI_CREDENTIALS_READ: '无法读取本机 devin CLI 登录文件',
  CLI_FAILED: 'Devin CLI 执行失败，未提供可安全展示的原因'
};

// Only these fixed messages and the actual numeric exit status may reach the settings UI.
export class DevinCliError extends Error {
  constructor(code, exitCode = null) {
    if (typeof code !== 'string' || !Object.hasOwn(messages, code)) code = 'CLI_FAILED';
    if (!Number.isInteger(exitCode) || exitCode < 0 || exitCode > 0xffffffff) exitCode = null;
    super(messages[code] + (exitCode === null ? '' : `（退出码 ${exitCode}）`));
    this.name = 'DevinCliError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

function isFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

export function cliPath(explicitPath = '') {
  // Respect an explicit path, including the CLI supplied by Desktop. Never launch the IDE or substitute another binary.
  if (explicitPath) return isFile(explicitPath) && !/^devin-desktop(?:\.exe)?$/i.test(basename(explicitPath)) ? explicitPath : '';
  const exe = process.platform === 'win32' ? 'devin.exe' : 'devin';
  for (const dir of (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':')) {
    if (dir && isFile(join(dir, exe))) return join(dir, exe);
  }
  for (const p of [join(homedir(), '.local', 'bin', exe), '/usr/local/bin/devin', '/opt/homebrew/bin/devin']) {
    if (isFile(p)) return p;
  }
  return '';
}

export function cliCredentialsPath() {
  if (process.platform === 'win32' && process.env.APPDATA) {
    return join(process.env.APPDATA, 'devin', 'credentials.toml');
  }
  return join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'devin', 'credentials.toml');
}

function tomlString(value) {
  // CLI keys/URLs are single-line; never let an input add another TOML assignment.
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) throw new DevinCliError('CLI_CACHE');
  return '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"';
}

export function credentials(key, server, webapp, api) {
  return [
    ['windsurf_api_key', key],
    ['api_server_url', server || DEFAULT_SERVER],
    ['devin_webapp_host', webapp || 'app.devin.ai'],
    ['devin_api_url', api || 'https://api.devin.ai']
  ]
    .map(([k, v]) => `${k} = ${tomlString(v)}\n`)
    .join('');
}

export function readCredentials(text) {
  const out = {};
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = /^\s*([A-Za-z0-9_]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*$/.exec(line);
    if (m) out[m[1]] = m[2] !== undefined ? m[2].replace(/\\(.)/g, '$1') : m[3];
  }
  return out;
}

function normalizeCliServer(value) {
  const raw = String(value || '').trim().replace(/\/+$/, '');
  if (!raw) return DEFAULT_SERVER;
  try {
    const url = new URL(raw);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return DEFAULT_SERVER;
    return url.origin + url.pathname.replace(/\/+$/, '');
  } catch {
    return DEFAULT_SERVER;
  }
}

async function privateDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const st = await lstat(path);
  // Windows ACLs are inherited from the user's profile. POSIX: fail closed on unsafe existing directories.
  if (!st.isDirectory() || (process.platform !== 'win32' && ((st.mode & 0o077) || st.uid !== process.getuid()))) {
    throw new DevinCliError('CLI_CACHE');
  }
}

export async function homeFor(key, server, cacheBase) {
  try {
    const content = credentials(key, server);
    const base = resolve(cacheBase || join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'dsh-devin-provider'));
    const home = join(base, createHash('sha256').update(key).update('\0').update(server || DEFAULT_SERVER).digest('hex').slice(0, 16));
    const dir = join(home, 'devin');
    for (const path of [base, home, dir]) await privateDirectory(path);
    // Never follow an existing credential file (e.g. a link into the user's real login).
    // Publish a fully written 0600 copy so concurrent readers cannot see a partial or stale key.
    const tmp = join(dir, `credentials-${randomUUID()}.tmp`);
    const fh = await open(tmp, 'wx', 0o600);
    try {
      try { await fh.writeFile(content); } finally { await fh.close(); }
      await rename(tmp, join(dir, 'credentials.toml'));
    } finally {
      await rm(tmp, { force: true });
    }
    return home;
  } catch (err) {
    throw new DevinCliError(err?.code === 'EACCES' || err?.code === 'EPERM' ? 'CLI_PERMISSION' : 'CLI_CACHE');
  }
}

// Allow network/OS plumbing, not account/server overrides, agent sockets, debug hooks or arbitrary secrets.
const baseEnv = /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TMPDIR|TEMP|TMP|LANG|LANGUAGE|LC_ALL|LC_CTYPE|TZ|(?:ALL|HTTP|HTTPS|NO)_PROXY|SSL_CERT_(?:FILE|DIR))$/i;

function isolatedEnv(home) {
  const env = {};
  for (const k of Object.keys(process.env)) if (baseEnv.test(k)) env[k] = process.env[k];
  return {
    ...env, HOME: home, USERPROFILE: home, XDG_DATA_HOME: home, APPDATA: home, LOCALAPPDATA: home,
    XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), XDG_STATE_HOME: join(home, '.state')
  };
}

const STDOUT_LIMIT = 8 * 1024 * 1024; // Model catalogs, including combinations, are larger than status/diagnostic text.
const DIAGNOSTIC_LIMIT = 8 * 1024;
const loginMarker = /^\s*(?:Status:\s*)?Logged in\b/im;
const stripColor = (text) => text.replace(/\x1b\[[0-9;]*m/g, '');
const knownDiagnostics = [
  ['CLI_PERMISSION', /\b(?:CLI access is disabled|permission denied|permission_denied|access denied|forbidden|not authorized to access)\b/i],
  ['CLI_PERMISSION', /\b(?:HTTP(?: status)?|status code)[: ]+403\b/i],
  ['CLI_NOT_LOGGED_IN', /^\s*(?:(?:Error|Status|Caused by):\s*)?(?:not logged in|authentication required|invalid (?:session )?token|unauthenticated|unauthorized)\b/im],
  ['CLI_NOT_LOGGED_IN', /\b(?:HTTP(?: status)?|status code)[: ]+401\b|\btry logging out and logging in again\b/i],
  ['CLI_NO_CATALOG', /\b(?:no (?:available models|models (?:available|found|returned)|model catalog)|model catalog (?:unavailable|not found))\b/i],
  ['CLI_TIMEOUT', /\b(?:timed out|timeout exceeded|deadline exceeded)\b/i]
];

function diagnostic(text) {
  // Inspect only a bounded excerpt. No part of it (or of the spawn Error or abort reason) is ever returned.
  text = stripColor(text.slice(0, DIAGNOSTIC_LIMIT))
    .replace(/^\s*(?:Credentials path|File|Email|Name|Tier|Plan|Team ID)\s*:.*$/gim, '');
  return knownDiagnostics.find(([, pattern]) => pattern.test(text))?.[0] ?? null;
}

function spawnFailure(err) {
  if (err?.code === 'ENOENT') return 'CLI_NOT_FOUND';
  if (err?.code === 'EACCES' || err?.code === 'EPERM') return 'CLI_PERMISSION';
  return 'CLI_FAILED';
}

export async function runCLI(home, args, { executable = '', spawnImpl = spawn, signal, timeoutMs = 30_000 } = {}) {
  if (signal?.aborted) throw new DevinCliError('CLI_CANCELLED');
  const path = cliPath(executable);
  if (!path) throw new DevinCliError('CLI_NOT_FOUND');
  const authStatus = args[0] === 'auth' && args[1] === 'status';
  const limit = authStatus ? 64 * 1024 : STDOUT_LIMIT;
  const options = {
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    ...(home ? { env: isolatedEnv(resolve(home)), cwd: resolve(home) } : {})
  };
  return new Promise((res, rej) => {
    let child;
    try { child = spawnImpl(resolve(path), args, options); } catch (err) { return rej(new DevinCliError(spawnFailure(err))); }
    let done = false;
    const finish = (err, result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) rej(err); else res(result);
    };
    const stop = (code) => {
      if (done) return;
      // The child is read-only and in-process. Do not wait indefinitely for a cooperative exit or inherited pipes.
      finish(new DevinCliError(code));
      try { child.kill('SIGKILL'); } catch {}
      child.stdout?.destroy?.();
      child.stderr?.destroy?.();
    };
    const onAbort = () => stop('CLI_CANCELLED');
    const timer = setTimeout(() => stop('CLI_TIMEOUT'), timeoutMs);
    const stdout = [], stderr = [];
    let outBytes = 0, errBytes = 0;
    child.stdout?.on('data', (b) => {
      if (done) return;
      const chunk = Buffer.isBuffer(b) ? b : Buffer.from(b);
      outBytes += chunk.length;
      if (outBytes > limit) return stop('CLI_OUTPUT_LIMIT');
      if (chunk.length) stdout.push(chunk);
    });
    child.stderr?.on('data', (b) => {
      if (done || errBytes >= DIAGNOSTIC_LIMIT) return;
      const chunk = Buffer.isBuffer(b) ? b : Buffer.from(b);
      const take = Math.min(chunk.length, DIAGNOSTIC_LIMIT - errBytes);
      if (take) stderr.push(Buffer.from(chunk.subarray(0, take)));
      errBytes += take;
    });
    for (const stream of [child.stdout, child.stderr]) stream?.on('error', () => stop('CLI_FAILED'));
    child.on('error', (err) => finish(new DevinCliError(spawnFailure(err))));
    child.once('close', (code, terminatedBy) => {
      if (done) return;
      if (terminatedBy || !Number.isInteger(code)) return finish(new DevinCliError('CLI_INTERRUPTED'));
      const raw = Buffer.concat(stdout, outBytes).toString('utf8');
      const out = authStatus ? stripColor(raw) : raw;
      const err = stripColor(Buffer.concat(stderr, errBytes).toString('utf8'));
      if (authStatus && home && (!readsHome(out, home) || !readsHome(err, home))) {
        return finish(new DevinCliError('CLI_HOME_MISMATCH', code));
      }
      const stderrReason = diagnostic(err);
      const stdoutReason = diagnostic(out);
      const reason = stderrReason ?? stdoutReason;
      if (authStatus && reason === 'CLI_NOT_LOGGED_IN') {
        // Never reject a credential on conflicting status/diagnostic evidence.
        const conflict = loginMarker.test(out) || (stdoutReason && stdoutReason !== reason) || (err.trim() && !stderrReason);
        if (conflict) return finish(new DevinCliError('CLI_PARSE', code));
      }
      if (code !== 0 || (authStatus && reason)) return finish(new DevinCliError(reason || 'CLI_FAILED', code));
      // Public success shape is unchanged. Even warnings printed on a successful run are never exposed.
      if (!out.trim() && reason) return finish(new DevinCliError(reason, code));
      finish(null, { out, code });
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

function statusField(out, key) {
  for (const l of String(out ?? '').split(/\r?\n/)) {
    const t = l.trim();
    if (t.startsWith(key + ':')) return t.slice(key.length + 1).trim();
  }
  return '';
}

export function parseStatus(out) {
  if (!loginMarker.test(out)) return null;
  const field = (key) => statusField(out, key);
  const teamId = field('Team ID');
  return {
    user: field('Email') || field('Name'),
    plan: field('Tier') || field('Plan'),
    ...(teamId ? { teamId } : {})
  };
}

function realOrMissing(path) {
  try { return realpathSync(path); } catch (err) {
    if (err.code !== 'ENOENT' || dirname(path) === path) throw err;
    // Signed-out status can name a file not yet created. Still resolve any existing ancestor symlinks.
    return join(realOrMissing(dirname(path)), basename(path));
  }
}

export function readsHome(out, home) {
  if (!home) return true;
  for (const line of String(out ?? '').split(/\r?\n/)) {
    const match = /^\s*(?:Credentials path|File)\s*:\s*(.*?)\s*$/i.exec(line);
    if (!match) continue; // Some older CLI versions omit the path entirely.
    const file = match[1];
    if (!isAbsolute(file)) return false;
    try {
      const rel = relative(realOrMissing(resolve(home)), realOrMissing(resolve(file)));
      if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return false;
    } catch { return false; }
  }
  return true;
}

export async function cliIdentity(home, opts) {
  try {
    const { out, code } = await runCLI(home, ['auth', 'status', '--process-model', 'in-process'], opts);
    const st = parseStatus(out);
    if (st?.user) return st;
    throw new DevinCliError('CLI_PARSE', code);
  } catch (err) {
    // Definitively signed out is not the same as an unverified account. Keep operational failures distinguishable.
    if (err instanceof DevinCliError && err.code === 'CLI_NOT_LOGGED_IN') return null;
    throw err;
  }
}

export async function cliModels(home, opts) {
  return (await cliCatalog(home, opts)).families;
}

export async function cliCatalog(home, opts) {
  const { out, code } = await runCLI(home, ['models', 'list', '--format', 'json', '--process-model', 'in-process'], opts);
  if (!out.trim()) throw new DevinCliError('CLI_NO_CATALOG', code);
  try {
    const catalog = parseCliCatalog(out);
    if (catalog.catalogVersion === CATALOG_VERSION) return catalog; // An explicitly empty account catalog is valid.
  } catch { /* JSON/shape errors can include untrusted input. */ }
  throw new DevinCliError(diagnostic(out) || 'CLI_PARSE', code);
}

export async function readCliCredentials(path = cliCredentialsPath()) {
  try {
    const c = readCredentials(await readFile(path, 'utf8'));
    // The token is bound to the server in this file, never a different account's inherited override.
    return { key: c.windsurf_api_key || '', server: normalizeCliServer(c.api_server_url) };
  } catch (err) {
    const code = err?.code === 'ENOENT' ? 'CLI_CREDENTIALS_NOT_FOUND'
      : err?.code === 'EACCES' || err?.code === 'EPERM' ? 'CLI_PERMISSION' : 'CLI_CREDENTIALS_READ';
    throw new DevinCliError(code);
  }
}
