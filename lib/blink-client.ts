/**
 * blink-client.ts — cliente mínimo de la API NO oficial de Blink (cámaras).
 *
 * Blink no publica una API: este flujo (OAuth v2 + PKCE + código de
 * verificación) replica el de la librería blinkpy 0.26 (MIT). Puede dejar de
 * funcionar si Blink cambia su sistema. Solo se usa para pedir UNA foto; no
 * arma ni desarma, no graba y no ve video.
 *
 * Nunca escribir en logs la clave, los tokens ni las respuestas de login.
 */
import crypto from 'crypto';

const OAUTH_BASE = 'https://api.oauth.blink.com';
const AUTHORIZE_URL = `${OAUTH_BASE}/oauth/v2/authorize`;
const SIGNIN_URL = `${OAUTH_BASE}/oauth/v2/signin`;
const VERIFY_URL = `${OAUTH_BASE}/oauth/v2/2fa/verify`;
const RESEND_URL = `${OAUTH_BASE}/oauth/v2/2fa/resend`;
const TOKEN_URL = `${OAUTH_BASE}/oauth/token`;
const TIER_URL = 'https://rest-prod.immedia-semi.com/api/v1/users/tier_info';
const REDIRECT_URI = 'immedia-blink://applinks.blink.com/signin/callback';
const CLIENT_ID = 'ios';
const SCOPE = 'client';
const BROWSER_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1';
const TOKEN_UA = 'Blink/2511191620 CFNetwork/3860.200.71 Darwin/25.1.0';
const TIMEOUT_MS = 20_000;
const COMMAND_OK = 908;

export class BlinkError extends Error {}
/** Blink rechazó la sesión: hay que volver a conectar la cuenta a mano. */
export class BlinkAuthError extends BlinkError {}

export type BlinkCameraKind = 'camera' | 'mini' | 'doorbell';

export type BlinkCamera = {
  id: number;
  networkId: number;
  name: string;
  kind: BlinkCameraKind;
};

export type BlinkSession = {
  accessToken: string;
  refreshToken: string;
  /** epoch ms */
  expiresAt: number;
  hardwareId: string;
  accountId: number;
  tier: string;
};

/** Estado de un login a la espera del código de verificación. */
export type BlinkPendingLogin = {
  cookies: Record<string, string>;
  csrf: string;
  verifier: string;
  hardwareId: string;
  delivery: BlinkCodeDelivery;
};

/** Cómo envió Blink el código (sms, whatsapp, voice, email, push…) y a qué número. */
export type BlinkCodeDelivery = { method: string | null; phoneEnding: string | null };

type Cookies = Record<string, string>;

function storeCookies(res: Response, cookies: Cookies) {
  for (const line of res.headers.getSetCookie()) {
    const pair = line.split(';', 1)[0];
    const eq = pair.indexOf('=');
    if (eq > 0) cookies[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
  }
}

/** Petición al servidor de login con cookies; no sigue redirecciones. */
async function oauthFetch(url: string, cookies: Cookies, init: RequestInit = {}): Promise<Response> {
  const cookie = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
  const res = await fetch(url, {
    ...init,
    redirect: 'manual',
    cache: 'no-store',
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: {
      'User-Agent': BROWSER_UA,
      'Accept-Language': 'en-US,en;q=0.9',
      ...(init.headers as Record<string, string>),
      ...(cookie ? { Cookie: cookie } : {}),
    },
  });
  storeCookies(res, cookies);
  return res;
}

const isRedirect = (status: number) => status >= 300 && status < 400;

/** GET que sigue redirecciones solo dentro del servidor de login de Blink. */
async function oauthGetPage(url: string, cookies: Cookies): Promise<Response> {
  let current = url;
  for (let hop = 0; hop < 6; hop++) {
    const res = await oauthFetch(current, cookies, {
      headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
    });
    if (!isRedirect(res.status)) return res;
    const next = new URL(res.headers.get('location') ?? '', current);
    if (next.origin !== OAUTH_BASE) throw new BlinkError('Blink redirigió el login a un sitio inesperado');
    current = next.toString();
  }
  throw new BlinkError('Demasiadas redirecciones en el login de Blink');
}

function form(data: Record<string, string>) {
  return new URLSearchParams(data).toString();
}

const FORM_HEADERS = {
  'Content-Type': 'application/x-www-form-urlencoded',
  Accept: '*/*',
  Origin: OAUTH_BASE,
  Referer: SIGNIN_URL,
};

function extractCsrf(html: string): string | null {
  for (const m of Array.from(html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi))) {
    if (!/id=["']oauth-args["']/i.test(m[1])) continue;
    try {
      return JSON.parse(m[2])['csrf-token'] ?? null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Paso 1 del login. Devuelve la sesión, o el estado pendiente si Blink pide
 * el código de verificación (lo normal).
 */
export async function startLogin(
  email: string,
  password: string,
): Promise<{ session: BlinkSession } | { pending: BlinkPendingLogin }> {
  const cookies: Cookies = {};
  const hardwareId = crypto.randomUUID().toUpperCase();
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');

  const authorize = await oauthGetPage(
    `${AUTHORIZE_URL}?${form({
      app_brand: 'blink',
      app_version: '50.1',
      client_id: CLIENT_ID,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      device_brand: 'Apple',
      device_model: 'iPhone16,1',
      device_os_version: '26.1',
      hardware_id: hardwareId,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      scope: SCOPE,
    })}`,
    cookies,
  );
  if (authorize.status !== 200) throw new BlinkError(`Blink no aceptó iniciar el login (HTTP ${authorize.status})`);

  const page = await oauthGetPage(SIGNIN_URL, cookies);
  const csrf = page.status === 200 ? extractCsrf(await page.text()) : null;
  if (!csrf) throw new BlinkError('Blink cambió su página de login; hay que actualizar la integración');

  const signin = await oauthFetch(SIGNIN_URL, cookies, {
    method: 'POST',
    headers: FORM_HEADERS,
    body: form({ username: email, password, 'csrf-token': csrf }),
  });

  const body = await signin.json().catch(() => ({}));
  const pending: BlinkPendingLogin = { cookies, csrf, verifier, hardwareId, delivery: parseDelivery(body) };
  if (signin.status === 412) return { pending };
  if (signin.status === 202 && (body.tsv_state || body.tsv_methods || body.next_time_in_secs)) return { pending };
  if (isRedirect(signin.status)) return { session: await finishLogin(pending) };
  if (signin.status === 429) throw new BlinkError('Blink pide esperar antes de volver a intentar');
  throw new BlinkAuthError('Blink rechazó el correo o la clave');
}

function parseDelivery(body: any): BlinkCodeDelivery {
  const digits = String(body?.phone ?? '').replace(/\D/g, '');
  return { method: body?.tsv_state ? String(body.tsv_state) : null, phoneEnding: digits.slice(-2) || null };
}

/** Pide otro código, por WhatsApp (sirve en roaming) o por el medio habitual de la cuenta. */
export async function resendCode(pending: BlinkPendingLogin, whatsapp: boolean): Promise<BlinkPendingLogin> {
  const res = await oauthFetch(RESEND_URL, pending.cookies, {
    method: 'POST',
    headers: FORM_HEADERS,
    body: form({ 'csrf-token': pending.csrf, ...(whatsapp ? { tsv_method: 'whatsapp' } : {}) }),
  });
  const body = await res.json().catch(() => ({}));
  // 412 es la respuesta normal: "código enviado, falta verificar".
  if (res.status === 412) return { ...pending, delivery: parseDelivery(body) };
  if (res.status === 429) {
    const secs = Number(body.next_time_in_secs);
    throw new BlinkError(secs > 0 ? `Blink pide esperar ${Math.ceil(secs)} segundos para otro código` : 'Blink pide esperar antes de enviar otro código');
  }
  if (whatsapp && /whatsapp|method/.test(String(body.error_cause ?? ''))) {
    throw new BlinkError('Blink no pudo enviar el código por WhatsApp a ese número');
  }
  throw new BlinkError('Blink no pudo enviar otro código; empieza de nuevo');
}

/** Paso 2 del login: código de verificación que Blink envía por SMS o correo. */
export async function completeLogin(pending: BlinkPendingLogin, code: string): Promise<BlinkSession> {
  const res = await oauthFetch(VERIFY_URL, pending.cookies, {
    method: 'POST',
    headers: FORM_HEADERS,
    body: form({
      '2fa_code': code,
      'csrf-token': pending.csrf,
      remember_me: 'false',
      ...(pending.delivery.method ? { tsv_state: pending.delivery.method } : {}),
    }),
  });
  const body = res.status === 201 ? await res.json().catch(() => ({})) : {};
  if (body.status !== 'auth-completed') throw new BlinkAuthError('Código de verificación incorrecto o vencido');
  return finishLogin(pending);
}

async function finishLogin(pending: BlinkPendingLogin): Promise<BlinkSession> {
  const res = await oauthFetch(AUTHORIZE_URL, pending.cookies, { headers: { Accept: '*/*', Referer: SIGNIN_URL } });
  const location = isRedirect(res.status) ? res.headers.get('location') : null;
  const code = location ? new URL(location, OAUTH_BASE).searchParams.get('code') : null;
  if (!code) throw new BlinkError('Blink no entregó la autorización después del login');

  const token = await requestToken({
    app_brand: 'blink',
    client_id: CLIENT_ID,
    code,
    code_verifier: pending.verifier,
    grant_type: 'authorization_code',
    hardware_id: pending.hardwareId,
    redirect_uri: REDIRECT_URI,
    scope: SCOPE,
  });

  const tierRes = await fetch(TIER_URL, {
    headers: { Authorization: `Bearer ${token.accessToken}` },
    cache: 'no-store',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const tier = tierRes.ok ? await tierRes.json() : null;
  // `tier` termina en el nombre del servidor al que se manda el token: validarlo.
  if (!tier?.account_id || !/^[a-z0-9]+$/i.test(String(tier?.tier ?? ''))) {
    throw new BlinkError('Blink no informó la región de la cuenta');
  }
  return { ...token, hardwareId: pending.hardwareId, accountId: Number(tier.account_id), tier: String(tier.tier) };
}

async function requestToken(data: Record<string, string>) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'User-Agent': TOKEN_UA, 'Content-Type': 'application/x-www-form-urlencoded', Accept: '*/*' },
    body: form(data),
    cache: 'no-store',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status === 400 || res.status === 401) throw new BlinkAuthError('Blink cerró la sesión de la cuenta');
  if (!res.ok) throw new BlinkError(`Blink no renovó la sesión (HTTP ${res.status})`);
  const t = await res.json();
  if (!t.access_token || !t.refresh_token) throw new BlinkError('Respuesta de sesión incompleta de Blink');
  return {
    accessToken: t.access_token as string,
    refreshToken: t.refresh_token as string,
    expiresAt: Date.now() + Number(t.expires_in ?? 3600) * 1000,
  };
}

export const needsRefresh = (s: BlinkSession) => s.expiresAt - Date.now() < 5 * 60_000;

/** El refresh token rota: quien llama DEBE guardar la sesión devuelta. */
export async function refreshSession(s: BlinkSession): Promise<BlinkSession> {
  const token = await requestToken({
    grant_type: 'refresh_token',
    refresh_token: s.refreshToken,
    client_id: CLIENT_ID,
    scope: SCOPE,
    hardware_id: s.hardwareId,
  });
  return { ...s, ...token };
}

const apiBase = (s: BlinkSession) => `https://rest-${s.tier}.immedia-semi.com`;

async function api(s: BlinkSession, path: string, method: 'GET' | 'POST' = 'GET'): Promise<Response> {
  const url = new URL(path, apiBase(s));
  if (url.origin !== apiBase(s)) throw new BlinkError('Blink entregó una dirección inesperada');
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${s.accessToken}`, 'Content-Type': 'application/json' },
    cache: 'no-store',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new BlinkError(`Blink respondió HTTP ${res.status}`);
  return res;
}

type HomescreenDevice = { id: number; network_id: number; name: string; thumbnail?: string | number };

async function homescreen(s: BlinkSession) {
  const data = await (await api(s, `/api/v3/accounts/${s.accountId}/homescreen`)).json();
  const list = (key: string): HomescreenDevice[] => (Array.isArray(data?.[key]) ? data[key] : []);
  return { camera: list('cameras'), mini: list('owls'), doorbell: list('doorbells') };
}

export async function listCameras(s: BlinkSession): Promise<BlinkCamera[]> {
  const home = await homescreen(s);
  return (Object.keys(home) as BlinkCameraKind[]).flatMap((kind) =>
    home[kind].map((d) => ({ id: d.id, networkId: d.network_id, name: d.name, kind })),
  );
}

async function thumbnailPath(s: BlinkSession, cam: BlinkCamera): Promise<string | null> {
  const device = (await homescreen(s))[cam.kind].find((d) => d.id === cam.id);
  if (!device) throw new BlinkError('La cámara ya no aparece en la cuenta de Blink');
  const thumb = String(device.thumbnail ?? '');
  if (!thumb) return null;
  // Formato nuevo: ruta completa terminada en "&ext="; antiguo: ruta sin extensión.
  return thumb.endsWith('&ext=') ? thumb : `${thumb}.jpg`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Pide una foto nueva y la descarga. Falla antes que devolver una foto vieja. */
export async function takePhoto(s: BlinkSession, cam: BlinkCamera): Promise<{ image: Buffer; takenAt: Date }> {
  const before = await thumbnailPath(s, cam);

  const base = {
    camera: `/network/${cam.networkId}/camera/${cam.id}`,
    mini: `/api/v1/accounts/${s.accountId}/networks/${cam.networkId}/owls/${cam.id}`,
    doorbell: `/api/v1/accounts/${s.accountId}/networks/${cam.networkId}/doorbells/${cam.id}`,
  }[cam.kind];
  const command = await (await api(s, `${base}/thumbnail`, 'POST')).json();
  const takenAt = new Date();
  if (!command?.id) throw new BlinkError('La cámara no aceptó el pedido de foto');

  const deadline = Date.now() + 60_000;
  for (;;) {
    await sleep(2000);
    const st = await (await api(s, `/network/${command.network_id ?? cam.networkId}/command/${command.id}`)).json();
    if ((st.status_code ?? 0) !== COMMAND_OK) throw new BlinkError('La cámara no pudo tomar la foto (¿sin internet o sin luz?)');
    if (st.complete) break;
    if (Date.now() > deadline) throw new BlinkError('La cámara no respondió a tiempo');
  }

  // La dirección de la foto cambia con cada captura: si no cambió, sigue la vieja.
  for (let i = 0; i < 5; i++) {
    const path = await thumbnailPath(s, cam);
    if (path && path !== before) {
      const image = Buffer.from(await (await api(s, path)).arrayBuffer());
      if (image.length < 1000 || image[0] !== 0xff || image[1] !== 0xd8) {
        throw new BlinkError('Blink no entregó una foto válida');
      }
      return { image, takenAt };
    }
    await sleep(2000);
  }
  throw new BlinkError('Blink no publicó la foto nueva');
}
