import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth-guard';
import {
  EcowittError,
  connectStation,
  disconnectStation,
  getHangarWeather,
  getStation,
  listStations,
} from '@/lib/hangar-weather';

export const dynamic = 'force-dynamic';

/** GET /api/admin/hangar-weather — estado de la estación Ecowitt. */
export async function GET() {
  await requireAdmin();
  const [station, { weather, error }] = await Promise.all([getStation(), getHangarWeather()]);
  return NextResponse.json({ stationName: station?.name ?? null, observedAt: weather?.observedAt ?? null, error });
}

/** POST /api/admin/hangar-weather — conectar o desconectar la estación. */
export async function POST(req: NextRequest) {
  await requireAdmin();
  const body = await req.json().catch(() => ({}));
  try {
    if (body.action === 'disconnect') {
      await disconnectStation();
      return NextResponse.json({ ok: true });
    }
    const keys = { applicationKey: String(body.applicationKey ?? '').trim(), apiKey: String(body.apiKey ?? '').trim() };
    if (body.action !== 'connect' || !keys.applicationKey || !keys.apiKey) {
      return NextResponse.json({ error: 'Faltan las llaves de Ecowitt' }, { status: 400 });
    }
    const stations = await listStations(keys);
    if (stations.length === 0) throw new EcowittError('Esa cuenta de Ecowitt no tiene estaciones');
    const station = stations.length === 1 ? stations[0] : stations.find((s) => s.mac === body.mac);
    if (!station) return NextResponse.json({ stations });
    await connectStation(keys, station);
    return NextResponse.json({ ok: true });
  } catch (e) {
    const known = e instanceof EcowittError;
    if (!known) console.error('[Hangar weather] admin:', e instanceof Error ? e.message : 'error');
    return NextResponse.json({ error: known ? e.message : 'No se pudo conectar la estación' }, { status: 502 });
  }
}
