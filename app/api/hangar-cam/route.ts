import { NextResponse } from 'next/server';
import { getCamInfo } from '@/lib/hangar-cam';
import { getHangarWeather } from '@/lib/hangar-weather';

export const dynamic = 'force-dynamic';

/** GET /api/hangar-cam — foto y meteorología del hangar (requiere sesión, ver middleware). */
export async function GET() {
  const [{ connected, takenAt, daylight }, { weather }] = await Promise.all([getCamInfo(), getHangarWeather()]);
  return NextResponse.json({ connected, takenAt, daylight, weather });
}
