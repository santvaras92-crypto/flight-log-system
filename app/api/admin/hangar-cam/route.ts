import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth-guard';
import {
  BlinkError,
  completeLogin,
  listCameras,
  resendCode,
  startLogin,
  type BlinkCamera,
  type BlinkPendingLogin,
  type BlinkSession,
} from '@/lib/blink-client';
import { captureIfDue, connectCamera, disconnectCamera, getCamInfo } from '@/lib/hangar-cam';

export const dynamic = 'force-dynamic';

// Login a medio terminar, solo en memoria (Railway corre una instancia).
type Draft = { expires: number; pending?: BlinkPendingLogin; session?: BlinkSession; cameras?: BlinkCamera[] };
const g = globalThis as unknown as { __hangarCamDraft?: Draft };
const DRAFT_MS = 10 * 60_000;

async function afterLogin(session: BlinkSession) {
  const cameras = await listCameras(session);
  if (cameras.length === 0) throw new BlinkError('Esa cuenta de Blink no tiene cámaras');
  if (cameras.length > 1) {
    // Nunca elegir sola: podría mostrar a los pilotos una cámara privada.
    g.__hangarCamDraft = { expires: Date.now() + DRAFT_MS, session, cameras };
    return { step: 'camera', cameras: cameras.map(({ id, name }) => ({ id, name })) };
  }
  g.__hangarCamDraft = undefined;
  await connectCamera(session, cameras[0]);
  return { step: 'done' };
}

/** GET /api/admin/hangar-cam — estado con detalle para el admin. */
export async function GET() {
  await requireAdmin();
  return NextResponse.json(await getCamInfo());
}

/** POST /api/admin/hangar-cam — conectar la cuenta de Blink, sacar foto o desconectar. */
export async function POST(req: NextRequest) {
  await requireAdmin();
  const body = await req.json().catch(() => ({}));
  const draft = g.__hangarCamDraft && g.__hangarCamDraft.expires > Date.now() ? g.__hangarCamDraft : undefined;
  const expired = () => NextResponse.json({ error: 'El login venció, empieza de nuevo' }, { status: 400 });

  try {
    switch (body.action) {
      case 'login': {
        if (!body.email || !body.password) {
          return NextResponse.json({ error: 'Falta el correo o la clave' }, { status: 400 });
        }
        const result = await startLogin(String(body.email).trim(), String(body.password));
        if ('session' in result) return NextResponse.json(await afterLogin(result.session));
        g.__hangarCamDraft = { expires: Date.now() + DRAFT_MS, pending: result.pending };
        return NextResponse.json({ step: 'code', delivery: result.pending.delivery });
      }
      case 'resend': {
        if (!draft?.pending) return expired();
        const pending = await resendCode(draft.pending, body.whatsapp === true);
        g.__hangarCamDraft = { expires: Date.now() + DRAFT_MS, pending };
        return NextResponse.json({ step: 'code', delivery: pending.delivery });
      }
      case 'code': {
        if (!draft?.pending) return expired();
        return NextResponse.json(await afterLogin(await completeLogin(draft.pending, String(body.code ?? '').trim())));
      }
      case 'camera': {
        const camera = draft?.cameras?.find((c) => c.id === body.cameraId);
        if (!draft?.session || !camera) return expired();
        await connectCamera(draft.session, camera);
        g.__hangarCamDraft = undefined;
        return NextResponse.json({ step: 'done' });
      }
      case 'capture':
        return NextResponse.json({ result: await captureIfDue(true) });
      case 'disconnect':
        await disconnectCamera();
        return NextResponse.json({ step: 'login' });
      default:
        return NextResponse.json({ error: 'Acción desconocida' }, { status: 400 });
    }
  } catch (e) {
    const known = e instanceof BlinkError;
    if (!known) console.error('[Hangar cam] admin:', e instanceof Error ? e.message : 'error');
    return NextResponse.json({ error: known ? e.message : 'No se pudo conectar con Blink' }, { status: 502 });
  }
}
