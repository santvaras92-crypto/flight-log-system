import { NextResponse } from 'next/server';
import { getPhoto } from '@/lib/hangar-cam';

export const dynamic = 'force-dynamic';

/** GET /api/hangar-cam/image — última foto (requiere sesión, ver middleware). */
export async function GET() {
  const photo = await getPhoto();
  if (!photo) return NextResponse.json({ error: 'Sin foto' }, { status: 404 });
  return new NextResponse(new Uint8Array(photo.image), {
    headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, no-store' },
  });
}
