import { NextResponse } from "next/server";
import { getEnginePriceReadings, scrapeEnginePrice } from "@/lib/engine-price";
import type { EnginePriceReading } from "@/lib/engine-price-trend";

export const dynamic = "force-dynamic";

// Current engine price (cached 24 hours to avoid excessive requests) plus the
// stored quarterly readings, from which Cost Analysis derives the growth rate.
let cached: { price: number; core: number; total: number; fetchedAt: string; source: string } | null = null;
let cachedAt = 0;
const CACHE_MS = 24 * 60 * 60 * 1000; // 24 hours

const FALLBACK_PRICES = {
  price: 51168.0,   // verified manually on airpowerinc.com — Sep 3, 2026
  core: 23000.0,    // refundable core charge
  total: 74168.0,   // price + core
  fetchedAt: null as string | null,
  fallback: true,
};

export async function GET() {
  // null = could not be read (the client keeps its current rate)
  const readings: EnginePriceReading[] | null = await getEnginePriceReadings().catch((e) => {
    console.error("[engine-price] readings:", e);
    return null;
  });

  const now = Date.now();
  if (cached && now - cachedAt < CACHE_MS) {
    return NextResponse.json({ ...cached, readings, fromCache: true });
  }

  try {
    const { price, core, total } = await scrapeEnginePrice();
    cached = { price, core, total, fetchedAt: new Date().toISOString(), source: "airpowerinc.com (scraped)" };
    cachedAt = now;
    return NextResponse.json({ ...cached, readings, fromCache: false });
  } catch (err: any) {
    if (cached) {
      return NextResponse.json({ ...cached, readings, fromCache: true, error: err.message });
    }
    // Last stored reading if there is one; otherwise the manually verified price
    const last = readings?.[readings.length - 1];
    return NextResponse.json({
      ...FALLBACK_PRICES,
      ...(last ? { price: last.usd, total: last.usd + FALLBACK_PRICES.core, fetchedAt: last.date } : {}),
      readings,
      fromCache: false,
      source: last ? `airpowerinc.com (reading ${last.date})` : "hardcoded (error)",
      error: err.message,
    });
  }
}
