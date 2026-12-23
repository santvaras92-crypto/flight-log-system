// Lectura de la tabla anual de UF del SII (uf<año>.htm). Sin dependencias ni red.

const MESES = [
  'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
  'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre',
];

export const plausibleUF = (v: unknown): v is number =>
  typeof v === 'number' && v > 10_000 && v < 200_000;

/**
 * Convierte el HTML del SII en { "YYYY-MM-DD": valor }. Cada mes viene en su
 * bloque `id="mes_<nombre>"`, con pares día (th) / valor (td).
 *
 * Los valores se usan para cobrar, así que ante cualquier rareza (cambio de
 * formato, salto entre días seguidos) se rechaza la tabla completa y responden
 * las otras fuentes.
 */
export function parseSiiYear(html: string, year: number): Record<string, number> {
  const out: Record<string, number> = {};
  MESES.forEach((mes, m) => {
    const start = html.search(new RegExp(`id=["']mes_${mes}["']`, 'i'));
    if (start < 0) return;
    const rest = html.slice(start + 1);
    const end = rest.search(/id=["']mes_/i);
    const block = end < 0 ? rest : rest.slice(0, end);
    const daysInMonth = new Date(Date.UTC(year, m + 1, 0)).getUTCDate();
    const cells = /<th[^>]*>\s*(?:<strong>)?\s*(\d{1,2})\s*(?:<\/strong>)?\s*<\/th>\s*<td[^>]*>([^<]*)<\/td>/gi;
    for (let c = cells.exec(block); c; c = cells.exec(block)) {
      const day = Number(c[1]);
      const text = c[2].replace(/&nbsp;|\s/g, '');
      if (!text) continue; // día aún no publicado
      const valor = /^\d{2,3}\.\d{3},\d{1,2}$/.test(text)
        ? Number(text.replace('.', '').replace(',', '.'))
        : NaN;
      if (day < 1 || day > daysInMonth || !plausibleUF(valor)) {
        throw new Error(`SII: valor inesperado en ${mes} ${day}: "${text}"`);
      }
      const iso = `${year}-${String(m + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      if (out[iso] !== undefined && out[iso] !== valor) throw new Error(`SII: ${iso} repetido con otro valor`);
      out[iso] = valor;
    }
  });

  const dates = Object.keys(out).sort();
  if (dates.length === 0) throw new Error(`SII: no se encontró la tabla de ${year}`);
  dates.forEach((iso, i) => {
    // Deben ser días consecutivos desde el 1 de enero, y la UF varía muy poco al día.
    const expected = new Date(Date.UTC(year, 0, 1 + i)).toISOString().slice(0, 10);
    if (iso !== expected) throw new Error(`SII: falta el ${expected}`);
    if (i > 0 && Math.abs(out[iso] / out[dates[i - 1]] - 1) > 0.005) {
      throw new Error(`SII: salto anormal el ${iso}`);
    }
  });
  return out;
}
