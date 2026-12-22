import { NextRequest, NextResponse } from 'next/server';
import { recordEnginePriceReading } from '@/lib/engine-price';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * POST /api/cron/engine-price
 * Quarterly cron: stores the real engine price, which updates the growth rate
 * used by Cost Analysis. Fails (502) without storing anything if there is no
 * reliable price, so the workflow run shows up as failed.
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
  try {
    return NextResponse.json({ ok: true, ...(await recordEnginePriceReading()) });
  } catch (error: any) {
    console.error('[Engine Price Cron] Error:', error);
    return NextResponse.json({ ok: false, error: error.message }, { status: 502 });
  }
}
