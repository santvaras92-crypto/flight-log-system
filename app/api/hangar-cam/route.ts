import { NextResponse } from 'next/server';
import { getCamInfo } from '@/lib/hangar-cam';

export const dynamic = 'force-dynamic';

/** GET /api/hangar-cam — estado de la foto del hangar (requiere sesión, ver middleware). */
export async function GET() {
  const { connected, takenAt, daylight } = await getCamInfo();
  return NextResponse.json({ connected, takenAt, daylight });
}
