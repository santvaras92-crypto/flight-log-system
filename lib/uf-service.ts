// UF Service: valor diario de la UF (Unidad de Fomento).
//
// Regla: un vuelo se cobra con la UF EXACTA del día en que se voló. Nunca se
// usa la de otro día ni un valor aproximado. Para que eso no dependa de un solo
// sitio, el valor se busca en este orden:
//   1. Memoria del proceso y AppCache (`uf-year:<año>`), que guardan el año.
//   2. SII (tabla oficial del año), mindicador.cl y findic.cl, con reintento.
// La UF se publica por adelantado (hasta el día 9 del mes siguiente), así que
// startUFScheduler() la deja guardada antes de que haga falta.
import { prisma } from './prisma';
import { parseSiiYear, plausibleUF } from './uf-parse';

type UFYear = Record<string, number>; // "YYYY-MM-DD" → valor

const FETCH_TIMEOUT_MS = 5000;
// Ventaja que se le da al SII (fuente oficial) antes de consultar los respaldos.
const BACKUP_DELAY_MS = 1200;
const ATTEMPTS = 2;
const REFRESH_INTERVAL_MS = 12 * 60 * 60 * 1000;

const memory = new Map<string, UFYear>();
const cacheKey = (year: string) => `uf-year:${year}`;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function get(url: string): Promise<Response> {
  const res = await fetch(url, {
    cache: 'no-store', // el caché es el nuestro: solo guarda valores validados
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res;
}

async function fromSii(year: string): Promise<UFYear> {
  const res = await get(`https://www.sii.cl/valores_y_fechas/uf/uf${year}.htm`);
  return parseSiiYear(await res.text(), Number(year));
}

/** mindicador.cl y findic.cl comparten el formato: /api/uf/DD-MM-YYYY → serie[]. */
async function fromIndicadorApi(host: string, iso: string): Promise<UFYear> {
  const [y, m, d] = iso.split('-');
  const data = await (await get(`https://${host}/api/uf/${d}-${m}-${y}`)).json();
  // El valor debe ser de esa fecha exacta, nunca de otro día.
  const point = data?.serie?.find((p: { fecha?: string }) => p.fecha?.startsWith(iso));
  if (!point || !plausibleUF(point.valor)) throw new Error(`${host}: sin UF para ${iso}`);
  return { [iso]: point.valor };
}

/** Lee lo guardado en la base. Si la base falla, se sigue con las fuentes. */
async function loadYear(year: string): Promise<UFYear> {
  try {
    const row = await prisma.appCache.findUnique({ where: { key: cacheKey(year) } });
    return row ? JSON.parse(row.value) : {};
  } catch (e) {
    console.error('[UF] caché no disponible:', e instanceof Error ? e.message : e);
    return {};
  }
}

async function remember(year: string, values: UFYear): Promise<void> {
  const saved = await loadYear(year);
  const merged = { ...saved, ...memory.get(year), ...values };
  memory.set(year, merged);
  if (Object.keys(values).every((k) => saved[k] === values[k])) return;
  try {
    const value = JSON.stringify(merged);
    await prisma.appCache.upsert({
      where: { key: cacheKey(year) },
      create: { key: cacheKey(year), value },
      update: { value },
    });
  } catch (e) {
    console.error('[UF] no se pudo guardar:', e instanceof Error ? e.message : e);
  }
}

/** Primera fuente que entregue la UF de esa fecha exacta. */
async function fetchUF(iso: string): Promise<UFYear> {
  const year = iso.slice(0, 4);
  const sii = fromSii(year).then((values) => {
    if (!values[iso]) throw new Error(`SII: sin UF para ${iso}`);
    return values;
  });
  // Los respaldos parten si el SII falla o si demora más que BACKUP_DELAY_MS.
  let siiOk = false;
  const siiFailed = new Promise<void>((resolve) => { sii.then(() => { siiOk = true; }, () => resolve()); });
  const backup = async (host: string) => {
    await Promise.race([siiFailed, sleep(BACKUP_DELAY_MS)]);
    if (siiOk) throw new Error(`${host}: no hizo falta`);
    return fromIndicadorApi(host, iso);
  };
  return Promise.any([sii, backup('mindicador.cl'), backup('findic.cl')]);
}

const inflight = new Map<string, Promise<number>>();

async function resolveUF(iso: string): Promise<number> {
  const year = iso.slice(0, 4);
  const saved = (await loadYear(year))[iso];
  if (saved) {
    memory.set(year, { ...memory.get(year), [iso]: saved });
    return saved;
  }
  let lastError: unknown;
  for (let i = 0; i < ATTEMPTS; i++) {
    if (i > 0) await sleep(500);
    try {
      const values = await fetchUF(iso);
      await remember(year, values);
      return values[iso];
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError;
}

/**
 * UF de una fecha calendario específica. Si ninguna fuente la entrega,
 * `exacta` es false y `valor` 0: quien llama no debe usarlo.
 *
 * @param date - Fecha del vuelo (Date o string ISO / YYYY-MM-DD).
 */
export async function getUFValueForDate(
  date: Date | string,
): Promise<{ valor: number; fecha: string; exacta: boolean }> {
  // Los vuelos se anclan a mediodía y la app usa las partes UTC de la fecha
  // (ver lib/date-utils.ts); aquí igual, sin depender de la zona del servidor.
  const d = new Date(date);
  if (isNaN(d.getTime())) return { valor: 0, fecha: String(date), exacta: false };
  const iso = d.toISOString().slice(0, 10);

  const known = memory.get(iso.slice(0, 4))?.[iso];
  if (known) return { valor: known, fecha: iso, exacta: true };

  try {
    // Varios vuelos pendientes del mismo día comparten una sola consulta.
    let pending = inflight.get(iso);
    if (!pending) {
      pending = resolveUF(iso).finally(() => inflight.delete(iso));
      inflight.set(iso, pending);
    }
    return { valor: await pending, fecha: iso, exacta: true };
  } catch (e) {
    const detail = e instanceof AggregateError ? e.errors.map(String).join(' | ') : String(e);
    console.error(`[UF] ninguna fuente entregó la UF del ${iso}: ${detail}`);
    return { valor: 0, fecha: iso, exacta: false };
  }
}

const todayChile = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(new Date());

/** UF de hoy (hora de Chile). Lanza error si no se puede obtener. */
export async function getUFValue(): Promise<{ valor: number; fecha: string }> {
  const { valor, fecha, exacta } = await getUFValueForDate(todayChile());
  if (!exacta) throw new Error(`UF del ${fecha} no disponible`);
  return { valor, fecha };
}

/** Guarda la tabla del SII, con los días ya publicados por adelantado. */
async function refreshUF(): Promise<void> {
  const today = todayChile();
  const year = today.slice(0, 4);
  try {
    await remember(year, await fromSii(year));
  } catch (e) {
    console.error('[UF] SII no disponible al actualizar:', e instanceof Error ? e.message : e);
    await getUFValueForDate(today); // al menos la de hoy, por los respaldos
  }
  // En diciembre el SII ya publica los primeros días de enero.
  if (today.slice(5, 7) === '12') {
    const next = String(Number(year) + 1);
    await fromSii(next).then((v) => remember(next, v)).catch(() => {});
  }
}

/** Actualiza la UF guardada al arrancar el servidor y cada 12 horas. */
export function startUFScheduler() {
  const g = globalThis as unknown as { __ufTimer?: ReturnType<typeof setInterval> };
  if (g.__ufTimer) return;
  const tick = () => { refreshUF().catch((e) => console.error('[UF] actualización:', e)); };
  g.__ufTimer = setInterval(tick, REFRESH_INTERVAL_MS);
  g.__ufTimer.unref?.();
  tick();
}

/**
 * Calculate flight cost based on UF
 * @param ufMultiplier - Number of UF per hour (default 4.5)
 * @param ufValue - Current UF value in CLP
 * @returns Rate per hour in CLP
 */
export function calculateUFRate(ufMultiplier: number = 4.5, ufValue: number): number {
  return Math.round(ufMultiplier * ufValue);
}

/**
 * Format UF value for display (Chilean format)
 */
export function formatUF(value: number): string {
  return new Intl.NumberFormat('es-CL', {
    style: 'currency',
    currency: 'CLP',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}

/**
 * Format CLP amount for display
 */
export function formatCLP(value: number): string {
  return new Intl.NumberFormat('es-CL', {
    style: 'currency',
    currency: 'CLP',
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(value);
}
