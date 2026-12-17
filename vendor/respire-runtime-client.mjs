import { readFile, lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHmac, randomBytes } from 'node:crypto';

export const TIMEOUTS = Object.freeze({ health: 3000, recall: 18000, write: 60000 });
const SCOPE_KEYS = ['account_id', 'instance_id', 'generation', 'space_id', 'data_dir'];
const UNSCOPED_POSTS = new Map([
  ['/v1/memories/recall', 'recall'],
  ['/v1/memories/candidates', 'write'],
  ['/v1/query-log/mark', 'write'],
]);
const SECRET_KEY = /^(?:[\w-]*(?:pass(?:word|wd)|pwd|api[_ -]?key|access[_ -]?key|token|authorization|secret|private[_ -]?key)|\u5bc6\u7801|\u53e3\u4ee4|\u79c1\u94a5)$/i;
const ALLOWED_PROTOCOL_KEYS = new Set(['review_token']);
const SECRET_TEXT = /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[A-Za-z0-9_-]{12,}|\b(?:sk|rk)_live_[A-Za-z0-9]{8,}|\bAIza[0-9A-Za-z_-]{35}\b|\bAKIA[0-9A-Z]{16}\b|\bBearer\s+[A-Za-z0-9._~+/=-]{8,}|:\/\/[^\s/:?#@]+:[^\s/?#@]+@|(?:pass(?:word|wd)|pwd|api[_ -]?key|access[_ -]?key|token|authorization|secret|private[_ -]?key|\u5bc6\u7801|\u53e3\u4ee4|\u79c1\u94a5)["']?\s*[:=\uFF1A]\s*\S+/i;

/** Conservative pre-flight blocking; callers must remove credentials before retrying. */
export function containsSecret(value) {
  if (typeof value === 'string') return SECRET_TEXT.test(value);
  if (Array.isArray(value)) return value.some(containsSecret);
  if (value && typeof value === 'object') {
    return Object.entries(value).some(([key, item]) =>
      (!ALLOWED_PROTOCOL_KEYS.has(key) && SECRET_KEY.test(key) && item !== null && item !== '') || containsSecret(item));
  }
  return false;
}

export class RuntimeError extends Error {
  constructor(code, message, status = null, problem = null) {
    super(message);
    this.name = 'RuntimeError';
    this.code = code;
    this.status = status;
    this.problem = problem;
  }
}

function fail(code, message) { throw new RuntimeError(code, message); }

function origin(value) {
  const url = new URL(value);
  const authority = String(value).trim().match(/^[^:]+:[\\/]*([^/?#\\]*)/)?.[1];
  if (!['http:', 'https:'].includes(url.protocol) || authority?.includes('@') || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    fail('invalid_url', 'Runtime URL must be an HTTP(S) origin without credentials');
  }
  return url.origin;
}

function local(url) {
  const host = new URL(url).hostname;
  return host === 'localhost' || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host);
}

function portUrl(port) {
  if (!/^\d+$/.test(String(port)) || Number(port) < 1 || Number(port) > 65535) {
    fail('invalid_port', 'Runtime port must be an integer from 1 to 65535');
  }
  return origin(`http://127.0.0.1:${Number(port)}`);
}

function requestPath(path) {
  const base = 'http://runtime.invalid';
  const url = new URL(path, base);
  if (!path.startsWith('/v1/') || path.includes('\\') ||
      !url.pathname.startsWith('/v1/') || url.hash) fail('invalid_path', 'Only Runtime /v1/ paths are allowed');
  return url.pathname;
}

async function optionalFile(path) {
  try { return await readFile(path, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function scopeOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.account_id !== 'string' || !value.account_id ||
      typeof value.instance_id !== 'string' || !value.instance_id ||
      !Number.isSafeInteger(value.generation) || value.generation < 0) {
    fail('scope_unavailable', 'Runtime scope requires account_id, instance_id, and generation');
  }
  return Object.fromEntries(SCOPE_KEYS.filter(key => value[key] !== undefined).map(key => [key, value[key]]));
}

function sameScope(expected, actual) {
  if (SCOPE_KEYS.some(key => expected[key] !== undefined && actual[key] !== undefined && expected[key] !== actual[key])) {
    fail('scope_mismatch', 'Runtime scope changed; no write was submitted');
  }
}

function validateHealth(health) {
  if (typeof health?.instance_id !== 'string' || !health.instance_id ||
      !Array.isArray(health.capabilities) || !['ready', 'starting', 'degraded'].includes(health.status)) {
    fail('invalid_health', 'Runtime returned invalid health metadata');
  }
  return health;
}

function segment(value) {
  if (typeof value !== 'string' || !value || value === '.' || value === '..') {
    fail('invalid_id', 'A nonempty identifier is required');
  }
  return encodeURIComponent(value);
}

export class RuntimeClient {
  constructor(options = {}) {
    const env = options.env ?? process.env;
    this.mainDataDir = options.mainDataDir ?? env.RSRS_DATA_DIR ?? join(homedir(), '.rsrs');
    this.remote = Boolean(options.remote || options.url !== undefined || options.port !== undefined);
    if (options.url !== undefined && options.port !== undefined) {
      fail('invalid_target', 'Specify either url or port');
    }
    this.target = options.url !== undefined ? origin(options.url) :
      options.port !== undefined ? portUrl(options.port) : null;
    if (this.remote && !this.target) fail('invalid_target', 'Remote profiles require an explicit target');
    this.token = options.token;
    this.env = env;
    this.expectedScope = options.expectedScope === undefined ? null : scopeOf(options.expectedScope);
    this.timeouts = { ...TIMEOUTS, ...options.timeouts };
    for (const value of Object.values(this.timeouts)) {
      if (!Number.isFinite(value) || value <= 0) fail('invalid_timeout', 'Timeouts must be positive milliseconds');
    }
    this.url = null;
    this.healthInfo = null;
  }

  async connect() {
    if (this.url) return this;
    if (!this.remote && this.token === undefined) {
      this.token = this.env.RSRS_RPC_TOKEN ??
        (await optionalFile(join(this.mainDataDir, 'runtime', 'token')))?.trim();
    }
    let endpoint = null;
    if (!this.target) {
      const text = await optionalFile(join(this.mainDataDir, 'runtime', 'endpoint.json'));
      if (text !== null) {
        endpoint = JSON.parse(text);
        const candidate = origin(endpoint.url);
        if (!local(candidate)) fail('invalid_endpoint', 'Local discovery must name a loopback origin');
        try {
          const health = await this._send(candidate, '/v1/health', 'GET', undefined, this.timeouts.health);
          if (endpoint.instance_id && endpoint.instance_id !== health.instance_id) {
            fail('endpoint_mismatch', 'Runtime endpoint identity does not match health');
          }
          this._connected(candidate, health);
          return this;
        } catch (error) {
          // Only an unreachable endpoint (no HTTP status) advances the documented discovery chain.
          if (!(error instanceof RuntimeError) || error.status !== null || !['transport_error', 'timeout'].includes(error.code)) throw error;
        }
      }
    }
    const url = this.target ?? portUrl(this.env.RSRS_RPC_PORT ?? 15169);
    const health = await this._send(url, '/v1/health', 'GET', undefined, this.timeouts.health);
    this._connected(url, health);
    return this;
  }

  _connected(url, health) {
    validateHealth(health);
    if (this.expectedScope) sameScope(this.expectedScope, scopeOf(health));
    this.url = url;
    this.healthInfo = health;
  }

  async _send(base, path, method, body, timeout, auth = this.token, proof) {
    const url = new URL(path, base);
    const headers = { Accept: 'application/json' };
    if (auth) headers.Authorization = `Bearer ${auth}`;
    if (proof) headers['X-Respire-Handshake-Proof'] = proof;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let response;
    const signal = AbortSignal.timeout(timeout);
    try {
      response = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'manual', signal });
      if (!response.ok) {
        let problem = null;
        let cancelCause;
        const contentType = response.headers?.get('content-type') || '';
        if (contentType.includes('json')) {
          try { problem = await response.json(); }
          catch (err) {
            if (!(err instanceof SyntaxError)) throw err;
            problem = null;
          }
        } else {
          try { await response.body?.cancel(); }
          catch (cause) { cancelCause = cause; }
        }
        const code = (problem && typeof problem.code === 'string' && problem.code) || 'http_error';
        const detail = problem && (typeof problem.detail === 'string' && problem.detail
          ? problem.detail
          : (typeof problem.title === 'string' && problem.title ? problem.title : null));
        const error = new RuntimeError(
          code,
          detail || `Runtime returned HTTP ${response.status}`,
          response.status,
          problem,
        );
        if (cancelCause !== undefined) error.cause = cancelCause;
        throw error;
      }
      if (response.status === 204) return null;
      return await response.json();
    } catch (error) {
      if (error instanceof RuntimeError) throw error;
      if (signal.aborted) throw new RuntimeError('timeout', 'Runtime request timed out');
      if (error instanceof SyntaxError) throw new RuntimeError('invalid_json', 'Runtime returned invalid JSON');
      const transportError = new RuntimeError('transport_error', 'Runtime transport failed');
      transportError.cause = error;
      throw transportError;
    }
  }

  async health() {
    await this.connect();
    const health = validateHealth(await this._send(this.url, '/v1/health', 'GET', undefined, this.timeouts.health));
    if (this.expectedScope) sameScope(this.expectedScope, scopeOf(health));
    return health;
  }

  async request(method, path, body) {
    method = method.toUpperCase();
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) fail('invalid_method', 'Unsupported HTTP method');
    const route = requestPath(path);
    // Snapshot caller-owned input before any asynchronous scope verification.
    body = body === undefined ? undefined : JSON.parse(JSON.stringify(body));
    if (containsSecret(body)) fail('contains_secret', 'Remove credentials before submitting this payload');
    if (route === '/v1/auth/handshake') fail('owner_required', 'Use ownerHandshake for owner authentication');
    await this.connect();
    if (route === '/v1/query-log' && method === 'GET') {
      const lease = await this.ownerHandshake();
      return this._send(this.url, path, method, body, this.timeouts.recall, lease.access_token);
    }
    const write = method !== 'GET';
    const unscopedTier = method === 'POST' ? UNSCOPED_POSTS.get(route) : undefined;
    if (write && !unscopedTier) {
      const submitted = body?.expected_scope;
      if (submitted !== undefined && (submitted === null || typeof submitted !== 'object' || Array.isArray(submitted))) {
        fail('scope_unavailable', 'Expected scope must be an object');
      }
      const pinned = scopeOf({ ...this.healthInfo, ...this.expectedScope });
      const expected = scopeOf({ ...pinned, ...submitted });
      sameScope(pinned, expected);
      sameScope(expected, scopeOf(await this.health()));
      if (method !== 'DELETE' || body !== undefined) body = { ...body, expected_scope: expected };
    }
    const timeout = this.timeouts[route === '/v1/health' ? 'health' : unscopedTier ?? (write ? 'write' : 'recall')];
    return this._send(this.url, path, method, body, timeout);
  }

  async ownerHandshake() {
    await this.connect();
    if (this.remote || !local(this.url)) fail('owner_required', 'Owner authentication requires local discovery');
    const health = await this.health();
    if (!health.capabilities?.includes('auth.handshake.v1')) fail('owner_unavailable', 'Runtime does not advertise owner handshake');
    if (!/^[A-Za-z0-9_-]+$/.test(health.instance_id)) fail('invalid_health', 'Unsafe Runtime instance identifier');
    const dir = join(this.mainDataDir, 'runtime', `.owner-credentials-${health.instance_id}`);
    for (const path of [dir, join(dir, 'secret')]) {
      const info = await lstat(path);
      if (info.isSymbolicLink() || (process.platform !== 'win32' &&
          ((info.mode & 0o077) !== 0 || info.uid !== process.getuid()))) {
        fail('owner_permissions', 'Owner credential must be private and owned by the current user');
      }
    }
    const secret = await readFile(join(dir, 'secret'));
    if (secret.length !== 48) fail('owner_credential', 'Invalid owner credential record');
    const payload = Buffer.alloc(41);
    secret.copy(payload, 0, 32, 48);
    payload.writeBigUInt64BE(BigInt(Date.now()), 16);
    randomBytes(16).copy(payload, 24);
    payload[40] = 8; // query-log:read
    const tag = createHmac('sha256', secret.subarray(0, 32))
      .update('respire-local-owner-proof-v1\0').update(payload).digest();
    const proof = `rhp1_${Buffer.concat([payload, tag]).toString('hex')}`;
    const lease = await this._send(this.url, '/v1/auth/handshake', 'POST',
      { scopes: ['query-log:read'] }, this.timeouts.health, null, proof);
    if (typeof lease?.access_token !== 'string' || !lease.access_token || lease.token_type !== 'Bearer' ||
        !Number.isFinite(lease.expires_in) || lease.expires_in <= 0 ||
        !Array.isArray(lease.scopes) || lease.scopes.length !== 1 || lease.scopes[0] !== 'query-log:read') {
      fail('invalid_lease', 'Runtime returned an invalid owner lease');
    }
    return lease;
  }

  recall(payload) { return this.request('POST', '/v1/memories/recall', payload); }
  candidates(payload) { return this.request('POST', '/v1/memories/candidates', payload); }
  write(payload) { return this.request('POST', '/v1/memories', payload); }
  resolve(prefix) { return this.request('GET', `/v1/memories/resolve?prefix=${segment(prefix)}`); }
  receipt(operationId) { return this.request('GET', `/v1/memories/receipts/${segment(operationId)}`); }
  queryLog() { return this.request('GET', '/v1/query-log'); }
}
