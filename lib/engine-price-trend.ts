// Annual growth rate of the engine price (USD), used to project the overhaul cost.
// Pure module: shared by the server (cron, API) and the Cost Analysis tab.

export interface EnginePricePoint {
  t: number;      // decimal year
  usd: number;    // FOB list price, core not included
  label: string;
}

/** Documented prices, same P/N family (O-320-D2J factory rebuilt). */
export const ENGINE_PRICE_ANCHORS: EnginePricePoint[] = [
  { t: 2020.58, usd: 30516, label: 'Penn Yan · Aug 2020' },
  { t: 2021.92, usd: 37556, label: 'Eagle Nº1475 · Dec 2021' },
  { t: 2026.17, usd: 47415, label: 'Air Power · Mar 2026' },
  { t: 2026.67, usd: 51168, label: 'Air Power · Sep 2026' },
];

/** Rate set by the owner on 22-dic-2026. Governs until the first automatic reading. */
export const ENGINE_BASE_RATE = 0.065;

// The rate is fitted from Dec 2021 on: Aug 2020 → Dec 2021 is a +17%/yr shock
// that would inflate a rate meant for the next years.
const FIT_FROM = 2021.9;

/** One automatic reading of the market price. */
export interface EnginePriceReading {
  date: string;   // YYYY-MM-DD
  usd: number;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function decimalYear(date: string): number {
  const [y, m, d] = date.split('-').map(Number);
  return y + (m - 1 + (d - 1) / 31) / 12;
}

export function enginePricePoints(readings: EnginePriceReading[]): EnginePricePoint[] {
  return [
    ...ENGINE_PRICE_ANCHORS,
    ...readings.map(r => ({
      t: decimalYear(r.date),
      usd: r.usd,
      label: `Air Power · ${MONTHS[Number(r.date.slice(5, 7)) - 1]} ${r.date.slice(0, 4)}`,
    })),
  ].sort((a, b) => a.t - b.t);
}

/** Least-squares fit of ln(usd) = intercept + slope·t */
export function fitLogLinear(points: EnginePricePoint[]): { slope: number; intercept: number } {
  const xm = points.reduce((s, p) => s + p.t, 0) / points.length;
  const ym = points.reduce((s, p) => s + Math.log(p.usd), 0) / points.length;
  const slope = points.reduce((s, p) => s + (p.t - xm) * (Math.log(p.usd) - ym), 0)
    / points.reduce((s, p) => s + (p.t - xm) ** 2, 0);
  return { slope, intercept: ym - slope * xm };
}

/** Annual rate (0.065 = 6.5%): the owner's rate until there are readings, then the fit. */
export function engineAnnualRate(readings: EnginePriceReading[]): number {
  if (readings.length === 0) return ENGINE_BASE_RATE;
  return Math.exp(fitLogLinear(enginePricePoints(readings).filter(p => p.t >= FIT_FROM)).slope) - 1;
}
