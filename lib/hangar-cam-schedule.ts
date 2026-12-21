/** Reglas de horario de la foto del hangar (sin acceso a datos). */

export const PHOTO_INTERVAL_MIN = 30;
/** Pasado este tiempo la foto se muestra como antigua. */
export const PHOTO_STALE_MIN = 45;
// De noche la foto no sirve para ver el cielo. Hora de Chile.
export const DAY_START = '06:00';
export const DAY_END = '21:30';

export type CamStatus = {
  lastPhotoAt: string | null;
  lastAttemptAt: string | null;
  failures: number;
  error: string | null;
  /** Blink cerró la sesión: no reintentar hasta que un admin reconecte. */
  needsLogin: boolean;
};

export function isDaylightHours(now: Date): boolean {
  const hhmm = now.toLocaleTimeString('en-GB', {
    timeZone: 'America/Santiago',
    hour: '2-digit',
    minute: '2-digit',
  });
  return hhmm >= DAY_START && hhmm <= DAY_END;
}

const slot = (ms: number) => Math.floor(ms / (PHOTO_INTERVAL_MIN * 60_000));

export function captureDue(status: CamStatus, now: Date): boolean {
  if (status.needsLogin || !isDaylightHours(now)) return false;
  if (status.lastPhotoAt && slot(Date.parse(status.lastPhotoAt)) === slot(now.getTime())) return false;
  // Tras un fallo: reintentar a los 5, 10, 20 y luego cada 30 minutos.
  const waitMin = status.failures ? Math.min(5 * 2 ** (status.failures - 1), PHOTO_INTERVAL_MIN) : 0;
  return !status.lastAttemptAt || now.getTime() - Date.parse(status.lastAttemptAt) >= waitMin * 60_000;
}
