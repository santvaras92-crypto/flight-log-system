/**
 * hangar-cam.ts — última foto del cielo de Curacaví (cámara Blink del hangar).
 *
 * Todo vive en AppCache (sin cambios de esquema) y se sobrescribe: hay una sola
 * foto. La clave de Blink no se guarda; la sesión queda cifrada con
 * NEXTAUTH_SECRET y se renueva sola.
 */
import crypto from 'crypto';
import { prisma } from './prisma';
import {
  BlinkAuthError,
  BlinkError,
  needsRefresh,
  refreshSession,
  takePhoto,
  type BlinkCamera,
  type BlinkSession,
} from './blink-client';
import { captureDue, isDaylightHours, type CamStatus } from './hangar-cam-schedule';

const KEY_CONNECTION = 'hangar-cam:connection';
const KEY_PHOTO = 'hangar-cam:photo';
const KEY_STATUS = 'hangar-cam:status';
const KEY_LEASE = 'hangar-cam:lease';
const LEASE_MS = 3 * 60_000;

type Connection = { session: BlinkSession; camera: BlinkCamera };
type Photo = { takenAt: string; jpegBase64: string };

// ── Cifrado de la sesión ─────────────────────────────────────────────────────
function encryptionKey(): Buffer {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) throw new Error('NEXTAUTH_SECRET no configurado');
  return Buffer.from(crypto.hkdfSync('sha256', secret, '', 'hangar-cam', 32));
}

export function encrypt(text: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return JSON.stringify({ v: Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64') });
}

export function decrypt(value: string): string {
  const raw = Buffer.from(JSON.parse(value).v, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
}

// ── AppCache ─────────────────────────────────────────────────────────────────
const put = (key: string, value: string) =>
  prisma.appCache.upsert({ where: { key }, create: { key, value }, update: { value } });

const get = async (key: string) => (await prisma.appCache.findUnique({ where: { key } }))?.value ?? null;

async function readConnection(): Promise<Connection | null> {
  const value = await get(KEY_CONNECTION);
  if (!value) return null;
  try {
    return JSON.parse(decrypt(value));
  } catch {
    // NEXTAUTH_SECRET cambió: la sesión guardada ya no sirve.
    return null;
  }
}

const saveConnection = (c: Connection) => put(KEY_CONNECTION, encrypt(JSON.stringify(c)));

async function readStatus(): Promise<CamStatus> {
  const value = await get(KEY_STATUS);
  return value ? JSON.parse(value) : { lastPhotoAt: null, lastAttemptAt: null, failures: 0, error: null, needsLogin: false };
}

const saveStatus = (s: CamStatus) => put(KEY_STATUS, JSON.stringify(s));

/** Evita dos capturas a la vez, también entre instancias durante un deploy. */
async function takeLease(): Promise<boolean> {
  const { count } = await prisma.appCache.updateMany({
    where: { key: KEY_LEASE, updatedAt: { lt: new Date(Date.now() - LEASE_MS) } },
    data: { value: '1' },
  });
  return count === 1;
}

const releaseLease = () =>
  prisma.appCache.updateMany({ where: { key: KEY_LEASE }, data: { value: '0', updatedAt: new Date(0) } });

// ── Conexión (admin) ─────────────────────────────────────────────────────────
export async function connectCamera(session: BlinkSession, camera: BlinkCamera) {
  const status = await readStatus();
  await saveConnection({ session, camera });
  await saveStatus({ ...status, lastAttemptAt: null, failures: 0, error: null, needsLogin: false });
  await prisma.appCache.upsert({
    where: { key: KEY_LEASE },
    create: { key: KEY_LEASE, value: '0', updatedAt: new Date(0) },
    update: {},
  });
}

/** Olvida la cuenta de Blink y borra la foto. */
export async function disconnectCamera() {
  await prisma.appCache.deleteMany({ where: { key: { in: [KEY_CONNECTION, KEY_PHOTO, KEY_STATUS, KEY_LEASE] } } });
}

// ── Lectura ──────────────────────────────────────────────────────────────────
export async function getCamInfo() {
  const [connection, status] = await Promise.all([readConnection(), readStatus()]);
  return {
    connected: !!connection && !status.needsLogin,
    cameraName: connection?.camera.name ?? null,
    takenAt: status.lastPhotoAt,
    error: status.error,
    needsLogin: status.needsLogin,
    daylight: isDaylightHours(new Date()),
  };
}

export async function getPhoto(): Promise<{ takenAt: string; image: Buffer } | null> {
  const value = await get(KEY_PHOTO);
  if (!value) return null;
  const photo: Photo = JSON.parse(value);
  return { takenAt: photo.takenAt, image: Buffer.from(photo.jpegBase64, 'base64') };
}

// ── Captura ──────────────────────────────────────────────────────────────────
/** Toma la foto si corresponde. `force` ignora el horario (botón del admin). */
export async function captureIfDue(force = false): Promise<'ok' | 'skipped' | 'failed'> {
  if (!force && !captureDue(await readStatus(), new Date())) return 'skipped';
  if (!(await takeLease())) return 'skipped';
  try {
    // Releer con el turno tomado: otra instancia pudo haber renovado la sesión.
    const connection = await readConnection();
    const status = await readStatus();
    if (!connection || status.needsLogin || (!force && !captureDue(status, new Date()))) return 'skipped';

    const attempt = { ...status, lastAttemptAt: new Date().toISOString() };
    try {
      let { session } = connection;
      if (needsRefresh(session)) {
        session = await refreshSession(session);
        await saveConnection({ ...connection, session });
      }
      const { image, takenAt } = await takePhoto(session, connection.camera);
      // Un admin pudo desconectar la cámara mientras se tomaba la foto.
      if (!(await get(KEY_CONNECTION))) return 'skipped';
      const photo: Photo = { takenAt: takenAt.toISOString(), jpegBase64: image.toString('base64') };
      await put(KEY_PHOTO, JSON.stringify(photo));
      await saveStatus({ ...attempt, lastPhotoAt: photo.takenAt, failures: 0, error: null });
      return 'ok';
    } catch (e) {
      const error = e instanceof BlinkError ? e.message : 'No se pudo conectar con Blink';
      console.error('[Hangar cam]', error);
      await saveStatus({
        ...attempt,
        failures: status.failures + 1,
        error,
        needsLogin: e instanceof BlinkAuthError,
      });
      return 'failed';
    }
  } finally {
    await releaseLease();
  }
}

/** Revisa cada minuto si toca foto (:00 y :30). Lo arranca instrumentation.ts. */
export function startHangarCamScheduler() {
  const g = globalThis as unknown as { __hangarCamTimer?: ReturnType<typeof setInterval> };
  if (g.__hangarCamTimer) return;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await captureIfDue();
    } catch (e) {
      console.error('[Hangar cam] scheduler:', e instanceof Error ? e.message : e);
    } finally {
      running = false;
    }
  };
  g.__hangarCamTimer = setInterval(tick, 60_000);
  g.__hangarCamTimer.unref?.();
}
