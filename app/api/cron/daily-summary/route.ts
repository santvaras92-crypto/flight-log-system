import { NextRequest, NextResponse } from 'next/server';
import {
  buildDailySummary,
  dailySummarySubject,
  renderDailySummaryHtml,
  renderDailySummaryText,
} from '@/lib/daily-summary';

export const dynamic = 'force-dynamic';

/**
 * POST /api/cron/daily-summary
 * Envía el resumen diario de FlightLog por correo (Resend). Solo lectura en BD.
 *
 * Schedule: todos los días ~06:50 CLT (GitHub Actions, .github/workflows/daily-summary.yml)
 * Auth: Authorization: Bearer $CRON_SECRET
 *
 * ?preview=1  → no envía correo; devuelve el HTML (o texto con &format=text)
 * Destinatario: DAILY_SUMMARY_EMAIL || BACKUP_EMAIL || santvaras92@gmail.com
 */
export async function POST(req: NextRequest) {
  const expected = process.env.CRON_SECRET;
  if (!expected) {
    console.error('[Daily Summary Cron] CRON_SECRET not configured');
    return NextResponse.json({ ok: false, error: 'Cron secret not configured' }, { status: 500 });
  }
  const provided = req.headers.get('authorization')?.replace('Bearer ', '');
  if (provided !== expected) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  const url = new URL(req.url);
  const preview = url.searchParams.get('preview') === '1';

  try {
    const now = new Date();
    const summary = await buildDailySummary(now);
    const subject = dailySummarySubject(now);
    const html = renderDailySummaryHtml(summary);
    const text = renderDailySummaryText(summary);

    if (preview) {
      const asText = url.searchParams.get('format') === 'text';
      return new NextResponse(asText ? `${subject}\n\n${text}` : html, {
        status: 200,
        headers: { 'Content-Type': asText ? 'text/plain; charset=utf-8' : 'text/html; charset=utf-8' },
      });
    }

    const RESEND_API_KEY = process.env.RESEND_API_KEY;
    if (!RESEND_API_KEY) {
      console.error('[Daily Summary Cron] RESEND_API_KEY not configured');
      return NextResponse.json({ ok: false, error: 'RESEND_API_KEY not configured' }, { status: 500 });
    }
    const recipient = process.env.DAILY_SUMMARY_EMAIL || process.env.BACKUP_EMAIL || 'santvaras92@gmail.com';

    let lastError = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from: 'CC-AQI Flight Log <onboarding@resend.dev>',
            to: [recipient],
            subject,
            html,
            text,
          }),
        });
        if (res.ok) {
          const r = await res.json();
          console.log('[Daily Summary Cron] Email sent:', r.id);
          return NextResponse.json({
            ok: true,
            subject,
            id: r.id,
            pending: {
              flights: summary.pending.flights.length,
              deposits: summary.pending.deposits.length,
              fuel: summary.pending.fuel.length,
              pilots: summary.pending.pilots.length,
            },
          });
        }
        lastError = `Resend ${res.status}: ${await res.text()}`;
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e);
      }
      console.error(`[Daily Summary Cron] attempt ${attempt + 1} failed: ${lastError}`);
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    }
    return NextResponse.json({ ok: false, error: lastError }, { status: 502 });
  } catch (error) {
    console.error('[Daily Summary Cron] Error:', error);
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : 'Unknown error' }, { status: 500 });
  }
}
