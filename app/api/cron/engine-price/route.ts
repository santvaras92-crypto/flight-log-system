import { NextRequest, NextResponse } from 'next/server';
import { recordEnginePriceReading } from '@/lib/engine-price';

export const dynamic = 'force-dynamic';

/**
 * POST /api/cron/engine-price
 * Body: {"usd": 51168}. Stores a real engine price reading, which updates the
 * growth rate used by Cost Analysis. Rejects (422) an invalid or implausible
 * price without storing anything, so the workflow run shows up as failed.
 *
 * Auth: CRON_SECRET bearer header (same as monthly-backup).
 */
export async function POST(req: NextRequest) {
  const expectedSecret = process.env.CRON_SECRET;
  if (!expectedSecret) {
    return NextResponse.json({ ok: false, error: 'Cron secret not configured' }, { status: 500 });
  }
  if (req.headers.get('authorization')?.replace('Bearer ', '') !== expectedSecret) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }
  const body = await req.json().catch(() => null);
  try {
    return NextResponse.json({ ok: true, ...(await recordEnginePriceReading(Number(body?.usd))) });
  } catch (error: any) {
    console.error('[Engine Price Cron] Error:', error);
    return NextResponse.json({ ok: false, error: error.message }, { status: 422 });
  }
}
