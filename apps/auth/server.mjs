import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

const callbackPath = '/oauth/github/callback';
const localPath = '/oauth/review-studio';
const tokenUrl = 'https://github.com/login/oauth/access_token';
const proof = /^[A-Za-z0-9_-]{43}$/;
const authorizationCode = /^[A-Za-z0-9_-]{1,256}$/;
const isPort = (x) => Number.isInteger(x) && x >= 1024 && x <= 65535;
const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

function parseAuthOrigin(origin) {
  const url = URL.parse(origin ?? '');
  if (!url || url.origin !== origin || (url.protocol !== 'https:'
    && !(url.protocol === 'http:' && url.hostname === '127.0.0.1' && isPort(Number(url.port))))) {
    throw new Error('AUTH_ORIGIN must be an HTTPS origin or an explicit http://127.0.0.1 port for local testing.');
  }
  return url;
}

function reply(res, status, data) {
  const json = typeof data !== 'string';
  res.writeHead(status, { ...headers, 'Content-Type': json ? 'application/json' : 'text/plain; charset=utf-8' });
  res.end(json ? JSON.stringify(data) : data);
}

async function readJson(req) {
  if (req.headers['content-type'] !== 'application/json' || req.headers.origin !== undefined) return null;
  let body = '';
  req.setEncoding('utf8');
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 2048) return null;
  }
  try {
    const value = JSON.parse(body);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
}

export function createAuthServer({ origin, clientId, clientSecret }, requestGitHub = fetch) {
  const authUrl = parseAuthOrigin(origin);
  if (typeof clientId !== 'string' || !/^Iv(?:\d+\.)?[A-Za-z0-9]{12,96}$/.test(clientId)
    || typeof clientSecret !== 'string' || !clientSecret.trim()) {
    throw new Error('Set the Review Studio GitHub App Client ID and secret on the server.');
  }
  const redirectUri = `${origin}${callbackPath}`;
  const sign = (payload) => createHmac('sha256', clientSecret).update(`review-studio-oauth-state-v1:${origin}:${clientId}:${payload}`).digest();
  function stateFor(port, challenge) {
    const payload = Buffer.from(JSON.stringify({ port, challenge, expiresAt: Date.now() + 5 * 60_000, nonce: randomBytes(24).toString('base64url') })).toString('base64url');
    return `${payload}.${sign(payload).toString('base64url')}`;
  }
  function verifyState(state) {
    if (typeof state !== 'string' || !/^[A-Za-z0-9_-]{1,300}\.[A-Za-z0-9_-]{43}$/.test(state)) return null;
    const [payload, signature] = state.split('.');
    const received = Buffer.from(signature, 'base64url');
    if (received.length !== 32 || !timingSafeEqual(sign(payload), received)) return null;
    const value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return isPort(value.port) && proof.test(value.challenge) && value.expiresAt > Date.now() ? value : null;
  }

  async function handle(req, res) {
    const request = URL.parse(req.url, origin);
    if (request?.origin !== origin || (authUrl.protocol === 'http:' && req.headers.host !== authUrl.host)) {
      return reply(res, 400, 'Invalid request.');
    }
    if (req.method === 'GET' && request.pathname === '/healthz') return reply(res, 200, { service: 'review-studio-auth', status: 'ok' });
    if (req.method === 'POST' && request.pathname === '/oauth/github/start') {
      const body = await readJson(req);
      if (!body || !isPort(body.port) || typeof body.challenge !== 'string' || !proof.test(body.challenge)) {
        return reply(res, 400, { error: 'invalid_request' });
      }
      return reply(res, 200, { state: stateFor(body.port, body.challenge), clientId });
    }
    if (req.method === 'GET' && request.pathname === callbackPath) {
      const [state, ...moreStates] = request.searchParams.getAll('state');
      const data = verifyState(state);
      if (!data || moreStates.length) return reply(res, 400, '授权已失效，请返回 Review Studio 重试。');
      const [code, ...moreCodes] = request.searchParams.getAll('code');
      const [error, ...moreErrors] = request.searchParams.getAll('error');
      if (moreCodes.length || moreErrors.length || (error ? code !== undefined : !code || !authorizationCode.test(code))) {
        return reply(res, 400, 'GitHub 未返回授权码，请返回 Review Studio 重试。');
      }
      const destination = new URL(`http://127.0.0.1:${data.port}${localPath}`);
      destination.searchParams.set('state', state);
      if (error) destination.searchParams.set('error', error === 'access_denied' ? 'access_denied' : 'authorization_failed');
      else destination.searchParams.set('code', code);
      res.writeHead(303, { ...headers, Location: destination.href });
      res.end();
      return;
    }
    if (req.method === 'POST' && request.pathname === '/oauth/github/exchange') {
      const body = await readJson(req);
      const data = verifyState(body?.state);
      if (!data || typeof body.verifier !== 'string' || !proof.test(body.verifier) || typeof body.code !== 'string'
        || !authorizationCode.test(body.code) || createHash('sha256').update(body.verifier).digest('base64url') !== data.challenge) {
        return reply(res, 400, { error: 'invalid_proof' });
      }
      const response = await requestGitHub(tokenUrl, {
        method: 'POST', headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(15_000),
        body: new URLSearchParams({
          client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri,
          code: body.code, code_verifier: body.verifier,
        }),
      });
      if (!response.ok) return reply(res, 502, { error: 'github_exchange_failed' });
      const token = await response.json();
      if (!token || token.error !== undefined || typeof token.access_token !== 'string' || !/^ghu_[A-Za-z0-9_]+$/.test(token.access_token)
        || !Number.isInteger(token.expires_in) || token.expires_in < 1 || token.expires_in > 86_400) {
        return reply(res, 502, { error: 'github_exchange_failed' });
      }
      return reply(res, 200, { token: token.access_token, expiresIn: token.expires_in });
    }
    return reply(res, 404, 'Not found.');
  }

  return createServer({ maxHeaderSize: 8192, headersTimeout: 15_000, requestTimeout: 15_000 }, (req, res) => {
    void handle(req, res).catch(() => {
      console.error('Review Studio OAuth request failed.');
      if (res.headersSent || res.destroyed) res.destroy();
      else reply(res, 502, { error: 'auth_service_failed' });
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const origin = process.env.AUTH_ORIGIN;
  const url = parseAuthOrigin(origin);
  const server = createAuthServer({
    origin,
    clientId: process.env.GITHUB_CLIENT_ID,
    clientSecret: process.env.GITHUB_CLIENT_SECRET,
  });
  const local = url.protocol === 'http:';
  const port = local ? Number(url.port) : Number(process.env.PORT ?? '8080');
  if (!isPort(port)) throw new Error('PORT must be between 1024 and 65535.');
  const host = local ? '127.0.0.1' : '0.0.0.0';
  server.listen(port, host, () => console.log(`Review Studio OAuth listening on ${host}:${port}.`));
}
