import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { exec } from 'child_process';
import type { AuthStatus, LoginOptions, StoredOAuthTokens } from './types.js';

export const DEFAULT_AUTH_ORIGIN = process.env.FILEKIWI_AUTH_ORIGIN || 'https://file.kiwi';
export const DEFAULT_API_ORIGIN = (process.env.FILEKIWI_API || 'https://api.file.kiwi').replace(/\/+$/, '');
export const DEFAULT_CLIENT_ID = process.env.FILEKIWI_OAUTH_CLIENT_ID || 'filekiwi-cli';
export const DEFAULT_SCOPE = 'upload:write';

function toBase64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function getAuthFilePath(): string {
  if (process.env.FILEKIWI_AUTH_FILE) {
    return path.resolve(process.env.FILEKIWI_AUTH_FILE);
  }
  return path.join(os.homedir(), '.config', 'filekiwi', 'auth.json');
}

export function readStoredAuth(): StoredOAuthTokens | null {
  const file = getAuthFilePath();
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<StoredOAuthTokens>;
    if (!parsed.accessToken || typeof parsed.accessToken !== 'string') return null;
    return {
      accessToken: parsed.accessToken,
      refreshToken: typeof parsed.refreshToken === 'string' ? parsed.refreshToken : undefined,
      expiresAt: typeof parsed.expiresAt === 'number' ? parsed.expiresAt : 0,
      scope: typeof parsed.scope === 'string' ? parsed.scope : DEFAULT_SCOPE,
      clientId: typeof parsed.clientId === 'string' ? parsed.clientId : DEFAULT_CLIENT_ID,
      authOrigin: typeof parsed.authOrigin === 'string' ? parsed.authOrigin : DEFAULT_AUTH_ORIGIN,
    };
  } catch {
    return null;
  }
}

export function writeStoredAuth(tokens: StoredOAuthTokens): void {
  const file = getAuthFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(tokens, null, 2) + '\n', { mode: 0o600 });
}

export function clearStoredAuth(): void {
  const file = getAuthFilePath();
  fs.rmSync(file, { force: true });
}

function openBrowser(url: string): void {
  const plat = process.platform;
  const cmd = plat === 'darwin' ? 'open' : plat === 'win32' ? 'start ""' : 'xdg-open';
  exec(`${cmd} "${url}"`);
}

export async function refreshStoredTokens(stored: StoredOAuthTokens): Promise<StoredOAuthTokens> {
  if (!stored.refreshToken) {
    throw new Error('Saved OAuth session expired and has no refresh token. Run "filekiwi login".');
  }
  const tokenBase = (process.env.FILEKIWI_API || DEFAULT_API_ORIGIN).replace(/\/+$/, '');
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: stored.clientId || DEFAULT_CLIENT_ID,
    refresh_token: stored.refreshToken,
  });

  const res = await fetch(`${tokenBase}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}) as any);
    clearStoredAuth();
    throw new Error(
      errBody.error_description ||
        errBody.error ||
        `OAuth token refresh failed (${res.status}). Run "filekiwi login".`
    );
  }

  const data = (await res.json()) as {
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
  };
  const updated: StoredOAuthTokens = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || stored.refreshToken,
    expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
    scope: data.scope || stored.scope || DEFAULT_SCOPE,
    clientId: stored.clientId || DEFAULT_CLIENT_ID,
    authOrigin: stored.authOrigin || DEFAULT_AUTH_ORIGIN,
  };
  writeStoredAuth(updated);
  return updated;
}

export async function getAccessToken(options?: {
  accessToken?: string;
  autoRefresh?: boolean;
}): Promise<string | null> {
  if (options?.accessToken) return options.accessToken;
  if (process.env.FILEKIWI_ACCESS_TOKEN) return process.env.FILEKIWI_ACCESS_TOKEN;

  const stored = readStoredAuth();
  if (!stored) return null;

  const bufferMs = 60 * 1000;
  if (stored.expiresAt > Date.now() + bufferMs) {
    return stored.accessToken;
  }

  if (options?.autoRefresh === false || !stored.refreshToken) {
    return stored.expiresAt > Date.now() ? stored.accessToken : null;
  }

  const refreshed = await refreshStoredTokens(stored);
  return refreshed.accessToken;
}

export function getAuthStatus(): AuthStatus {
  const envToken = Boolean(process.env.FILEKIWI_ACCESS_TOKEN);
  const stored = readStoredAuth();
  if (envToken) {
    return {
      authenticated: true,
      source: 'env',
      authFile: getAuthFilePath(),
      hasRefreshToken: false,
    };
  }
  if (!stored) {
    return {
      authenticated: false,
      source: 'none',
      authFile: getAuthFilePath(),
      hasRefreshToken: false,
    };
  }
  const active = stored.expiresAt > Date.now() || Boolean(stored.refreshToken);
  return {
    authenticated: active,
    source: 'file',
    authFile: getAuthFilePath(),
    clientId: stored.clientId,
    scope: stored.scope,
    expiresAt: stored.expiresAt,
    hasRefreshToken: Boolean(stored.refreshToken),
  };
}

export async function login(options: LoginOptions = {}): Promise<StoredOAuthTokens> {
  const authOrigin = (options.authOrigin || DEFAULT_AUTH_ORIGIN).replace(/\/+$/, '');
  const clientId = options.clientId || DEFAULT_CLIENT_ID;
  const scope = options.scope || DEFAULT_SCOPE;
  const timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;

  const codeVerifier = toBase64Url(crypto.randomBytes(32));
  const codeChallenge = toBase64Url(crypto.createHash('sha256').update(codeVerifier).digest());
  const state = toBase64Url(crypto.randomBytes(24));

  const code = await new Promise<{ code: string; redirectUri: string }>((resolve, reject) => {
    let settled = false;
    let redirectUri = '';

    const server = http.createServer((req, res) => {
      if (!req.url) {
        res.writeHead(400);
        res.end('Bad Request');
        return;
      }
      const parsed = new URL(req.url, 'http://127.0.0.1');
      if (parsed.pathname !== '/callback') {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }

      const returnedState = parsed.searchParams.get('state') || '';
      const returnedError = parsed.searchParams.get('error');
      const returnedDesc = parsed.searchParams.get('error_description') || '';
      const authCode = parsed.searchParams.get('code') || '';

      if (returnedError) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          `<!doctype html><html><body style="font-family:system-ui,sans-serif;padding:2rem;text-align:center;"><h2>Authorization canceled</h2><p>${returnedError}${returnedDesc ? `: ${returnedDesc}` : ''}</p><p>You can close this tab.</p></body></html>`
        );
        finish(new Error(`OAuth authorization failed: ${returnedError}${returnedDesc ? ` (${returnedDesc})` : ''}`));
        return;
      }

      if (!authCode || returnedState !== state) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          '<!doctype html><html><body style="font-family:system-ui,sans-serif;padding:2rem;text-align:center;"><h2>Invalid OAuth callback</h2><p>State mismatch or missing code. Please try again.</p></body></html>'
        );
        finish(new Error('OAuth callback state mismatch or missing authorization code.'));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html><body style="font-family:system-ui,sans-serif;padding:2rem;text-align:center;"><h2>Signed in to file.kiwi</h2><p>You can close this tab and return to your terminal.</p></body></html>'
      );
      finish(null, { code: authCode, redirectUri });
    });

    const timer = setTimeout(() => {
      finish(new Error('OAuth login timed out. Please run "filekiwi login" again.'));
    }, timeoutMs);

    function finish(err: Error | null, value?: { code: string; redirectUri: string }) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      server.close();
      if (err) reject(err);
      else resolve(value!);
    }

    server.on('error', (err) => finish(err));

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        finish(new Error('Failed to start local OAuth callback server.'));
        return;
      }
      redirectUri = `http://127.0.0.1:${addr.port}/callback`;
      const authorizeUrl = new URL(`${authOrigin}/oauth/authorize`);
      authorizeUrl.searchParams.set('response_type', 'code');
      authorizeUrl.searchParams.set('client_id', clientId);
      authorizeUrl.searchParams.set('redirect_uri', redirectUri);
      authorizeUrl.searchParams.set('scope', scope);
      authorizeUrl.searchParams.set('state', state);
      authorizeUrl.searchParams.set('code_challenge', codeChallenge);
      authorizeUrl.searchParams.set('code_challenge_method', 'S256');

      const finalUrl = authorizeUrl.toString();
      options.onAuthUrl?.(finalUrl);
      if (options.openBrowser !== false) {
        openBrowser(finalUrl);
      }
    });
  });

  const tokenBody = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: clientId,
    redirect_uri: code.redirectUri,
    code: code.code,
    code_verifier: codeVerifier,
  });

  const tokenBase = (process.env.FILEKIWI_API || DEFAULT_API_ORIGIN).replace(/\/+$/, '');
  const tokenRes = await fetch(`${tokenBase}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: tokenBody.toString(),
  });

  if (!tokenRes.ok) {
    const errBody = await tokenRes.json().catch(() => ({}) as any);
    throw new Error(
      errBody.error_description || errBody.error || `OAuth token exchange failed (${tokenRes.status})`
    );
  }

  const tokenData = (await tokenRes.json()) as {
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
  };

  const stored: StoredOAuthTokens = {
    accessToken: tokenData.access_token,
    refreshToken: tokenData.refresh_token,
    expiresAt: Date.now() + (Number(tokenData.expires_in) || 3600) * 1000,
    scope: tokenData.scope || scope,
    clientId,
    authOrigin,
  };
  writeStoredAuth(stored);
  return stored;
}

export async function logout(): Promise<void> {
  const stored = readStoredAuth();
  if (stored) {
    const tokenBase = (process.env.FILEKIWI_API || DEFAULT_API_ORIGIN).replace(/\/+$/, '');
    const tokenToRevoke = stored.refreshToken || stored.accessToken;
    try {
      await fetch(`${tokenBase}/oauth/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          token: tokenToRevoke,
          client_id: stored.clientId || DEFAULT_CLIENT_ID,
        }).toString(),
      });
    } catch {
      // Clear local credentials even if network revocation fails.
    }
  }
  clearStoredAuth();
}
