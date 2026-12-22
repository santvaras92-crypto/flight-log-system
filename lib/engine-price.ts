import { prisma } from '@/lib/prisma';
import { ENGINE_PRICE_ANCHORS, engineAnnualRate, type EnginePriceReading } from '@/lib/engine-price-trend';

// Market price of the RENPL-RT8164 (Lycoming Rebuilt O-320-D2J) at Air Power Inc,
// and the history of quarterly readings that drives the engine growth rate.

const READINGS_KEY = 'engine-price-readings'; // AppCache row: EnginePriceReading[]
const MAX_JUMP = 0.25; // vs the last known price: beyond this, suspect the page, not the market

export interface ScrapedEnginePrice {
  price: number;
  core: number;
  total: number;
}

/** Reads the live price. Throws if the page can't be read or has no price. */
export async function scrapeEnginePrice(): Promise<ScrapedEnginePrice> {
  const res = await fetch(
    "https://www.airpowerinc.com/renpl-rt8164",
    {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "Accept-Encoding": "gzip, deflate, br",
        "Connection": "keep-alive",
        "Sec-Fetch-Dest": "document",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Site": "none",
      },
      cache: 'no-store', // bypass Next.js fetch cache — we handle our own 24h cache
    }
  );

  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();

  // Strategy 1: Extract from HTML span elements (multi-line safe with [\s\S])
  const priceMatch = html.match(/id="user-price-\d+"[^>]*>[\s\S]*?\$([0-9,]+\.\d{2})/);
  const coreMatch = html.match(/id="core-charge-\d+"[^>]*>[\s\S]*?\$([0-9,]+\.\d{2})/);
  const totalMatch = html.match(/id="price-value-\d+"[^>]*>[\s\S]*?\$([0-9,]+\.\d{2})/);

  // Strategy 2: Try legacy format (label + value on same line)
  const priceMatchLegacy = priceMatch || html.match(/Your Price:\s*\$([0-9,]+\.\d{2})/);
  const coreMatchLegacy = coreMatch || html.match(/Refundable Core Charge:\s*\$([0-9,]+\.\d{2})/);
  const totalMatchLegacy = totalMatch || html.match(/Your Price Plus Core:\s*\$([0-9,]+\.\d{2})/);

  const parsePrice = (m: RegExpMatchArray | null) =>
    m ? parseFloat(m[1].replace(/,/g, "")) : 0;

  let price = parsePrice(priceMatchLegacy);
  let core = parsePrice(coreMatchLegacy);
  let total = parsePrice(totalMatchLegacy);

  // Strategy 3: Extract from JSON-LD structured data as fallback
  if (price === 0) {
    const jsonLdMatch = html.match(/"price"\s*:\s*"([0-9.]+)"/);
    if (jsonLdMatch) {
      const jsonLdTotal = parseFloat(jsonLdMatch[1]);
      if (jsonLdTotal > 0) {
        // JSON-LD contains total (price + core). Estimate split based on known ratio.
        total = jsonLdTotal;
        // Known ratio: core ≈ 38.3% of total ($29,500 / $76,915)
        core = Math.round(jsonLdTotal * 0.383);
        price = Math.round(jsonLdTotal - core);
      }
    }
  }

  // Strategy 4: Extract from meta itemprop="price"
  if (price === 0) {
    const metaMatch = html.match(/itemprop="price"\s+content="([0-9.]+)"/);
    if (metaMatch) {
      const metaTotal = parseFloat(metaMatch[1]);
      if (metaTotal > 0) {
        total = metaTotal;
        core = Math.round(metaTotal * 0.383);
        price = Math.round(metaTotal - core);
      }
    }
  }

  if (!(price > 0)) throw new Error('price not found in page');
  return { price, core, total };
}

export async function getEnginePriceReadings(): Promise<EnginePriceReading[]> {
  const row = await prisma.appCache.findUnique({ where: { key: READINGS_KEY } });
  return row ? JSON.parse(row.value) : [];
}

/**
 * Stores a price read on the Air Power page ("Your Price", core not included) as this
 * month's reading; a second one in the same month replaces it. The price comes from the
 * caller because Air Power answers 403 to the Railway server.
 */
export async function recordEnginePriceReading(usd: number) {
  if (!(usd > 0)) throw new Error('usd must be a positive number');

  const date = new Date().toISOString().slice(0, 10);
  const all = await getEnginePriceReadings();
  const previous = all.filter(r => r.date.slice(0, 7) !== date.slice(0, 7));
  const lastUsd = previous.length
    ? previous[previous.length - 1].usd
    : ENGINE_PRICE_ANCHORS[ENGINE_PRICE_ANCHORS.length - 1].usd;
  if (Math.abs(usd / lastUsd - 1) > MAX_JUMP) {
    throw new Error(`price USD ${usd} is more than ${MAX_JUMP * 100}% away from the last one (USD ${lastUsd}); not recorded`);
  }

  const readings = [...previous, { date, usd }];
  const value = JSON.stringify(readings);
  await prisma.appCache.upsert({
    where: { key: READINGS_KEY },
    create: { key: READINGS_KEY, value },
    update: { value },
  });
  return { date, usd, previousRate: engineAnnualRate(previous), rate: engineAnnualRate(readings) };
}
