/**
 * hangar-weather.ts — datos en vivo de la estación Ecowitt de Curacaví (API oficial v3).
 *
 * Las llaves se guardan cifradas en AppCache; las lecturas solo en memoria.
 * La API lleva las llaves en la URL: nunca escribir la URL en logs ni errores.
 * El QNH es la presión relativa que calcula la estación según su calibración.
 */
import { prisma } from './prisma';
import { decrypt, encrypt } from './hangar-cam';

const API = 'https://api.ecowitt.net/api/v3/device';
const KEY_CONNECTION = 'hangar-weather:connection';
const CACHE_MS = 60_000;

export class EcowittError extends Error {}

export type EcowittKeys = { applicationKey: string; apiKey: string };
export type Station = { mac: string; name: string };
type Connection = EcowittKeys & { station: Station };

export type HangarWeather = {
  /** Hora de la lectura de viento en la estación. */
  observedAt: string;
  windKt: number;
  gustKt: number | null;
  windDir: number | null;
  tempC: number | null;
  dewPointC: number | null;
  qnhHpa: number | null;
  rainRateMm: number | null;
  rainDayMm: number | null;
};

async function call(path: string, keys: EcowittKeys, params: Record<string, string> = {}): Promise<any> {
  const query = new URLSearchParams({ application_key: keys.applicationKey, api_key: keys.apiKey, ...params });
  let body: any;
  try {
    const res = await fetch(`${API}/${path}?${query}`, { cache: 'no-store', signal: AbortSignal.timeout(15_000) });
    body = await res.json();
  } catch {
    throw new EcowittError('Ecowitt no respondió');
  }
  if (Number(body?.code) !== 0) throw new EcowittError(`Ecowitt rechazó la consulta: ${String(body?.msg ?? 'sin detalle').slice(0, 120)}`);
  return body.data;
}

export async function listStations(keys: EcowittKeys): Promise<Station[]> {
  const data = await call('list', keys, { limit: '50' });
  const list: any[] = Array.isArray(data?.list) ? data.list : [];
  return list.filter((d) => d.mac && Number(d.type) === 1).map((d) => ({ mac: String(d.mac), name: String(d.name) }));
}

function num(field: any): number | null {
  if (field?.value === undefined || field.value === null || field.value === '') return null;
  const n = Number(field.value);
  return Number.isFinite(n) ? n : null;
}

async function fetchWeather(c: Connection): Promise<HangarWeather> {
  const data = await call('real_time', c, {
    mac: c.station.mac,
    call_back: 'outdoor,wind,pressure,rainfall,rainfall_piezo',
    temp_unitid: '1', // °C
    pressure_unitid: '3', // hPa
    wind_speed_unitid: '8', // nudos
    rainfall_unitid: '12', // mm
  });
  const wind = data?.wind;
  const windKt = num(wind?.wind_speed);
  const time = Number(wind?.wind_speed?.time);
  if (windKt === null || !time) throw new EcowittError('La estación no tiene datos de las últimas 2 horas');
  // No mostrar millas por hora como nudos si la API ignora la unidad pedida.
  if (!/^(knots?|kts?|kn)$/i.test(String(wind.wind_speed.unit).trim())) {
    throw new EcowittError('Ecowitt entregó el viento en otra unidad');
  }
  const celsius = (f: any) => (/c|℃/i.test(String(f?.unit)) ? num(f) : null);
  const hpa = (f: any) => (/hpa/i.test(String(f?.unit)) ? num(f) : null);
  const rain = data.rainfall_piezo?.daily ? data.rainfall_piezo : data.rainfall;
  const mm = (f: any) => (/mm/i.test(String(f?.unit)) ? num(f) : null);
  return {
    observedAt: new Date(time * 1000).toISOString(),
    windKt,
    gustKt: num(wind.wind_gust),
    windDir: num(wind.wind_direction),
    tempC: celsius(data.outdoor?.temperature),
    dewPointC: celsius(data.outdoor?.dew_point),
    qnhHpa: hpa(data.pressure?.relative),
    rainRateMm: mm(rain?.rain_rate),
    rainDayMm: mm(rain?.daily),
  };
}

async function readConnection(): Promise<Connection | null> {
  const row = await prisma.appCache.findUnique({ where: { key: KEY_CONNECTION } });
  if (!row) return null;
  try {
    return JSON.parse(decrypt(row.value));
  } catch {
    return null;
  }
}

type Cache = { at: number; weather: HangarWeather | null; error: string | null };
const g = globalThis as unknown as { __hangarWeather?: { cache?: Cache; inflight?: Promise<Cache> } };
const state = (g.__hangarWeather ??= {});

/** Última lectura (máximo una consulta por minuto a Ecowitt, sin importar cuántos pilotos miren). */
export async function getHangarWeather(): Promise<Cache> {
  if (state.cache && Date.now() - state.cache.at < CACHE_MS) return state.cache;
  state.inflight ??= (async () => {
    const connection = await readConnection();
    let next: Cache = { at: Date.now(), weather: null, error: null };
    if (connection) {
      try {
        next.weather = await fetchWeather(connection);
      } catch (e) {
        // Conservar la lectura anterior: la tarjeta muestra su hora y avisa si es antigua.
        next = { ...next, weather: state.cache?.weather ?? null, error: e instanceof EcowittError ? e.message : 'Error al leer Ecowitt' };
        console.error('[Hangar weather]', next.error);
      }
    }
    state.cache = next;
    return next;
  })().finally(() => {
    state.inflight = undefined;
  });
  return state.inflight;
}

export async function getStation(): Promise<Station | null> {
  return (await readConnection())?.station ?? null;
}

/** Guarda las llaves solo si la estación entrega datos. */
export async function connectStation(keys: EcowittKeys, station: Station) {
  const connection: Connection = { ...keys, station };
  const weather = await fetchWeather(connection);
  const value = encrypt(JSON.stringify(connection));
  await prisma.appCache.upsert({ where: { key: KEY_CONNECTION }, create: { key: KEY_CONNECTION, value }, update: { value } });
  state.cache = { at: Date.now(), weather, error: null };
}

export async function disconnectStation() {
  await prisma.appCache.deleteMany({ where: { key: KEY_CONNECTION } });
  state.cache = undefined;
}
