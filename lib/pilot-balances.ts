/**
 * Saldos de pilotos: única fuente del cálculo para el dashboard admin
 * ("Pilot Accounts", "Pend Balance") y el resumen diario por correo.
 *
 * SOLO LECTURA: recibe los datos ya leídos y no consulta ni escribe la base.
 * Saldo = depósitos (CSV + BD) − costo de vuelos (BD, por código cliente)
 *         + combustible (CSV + Transaction FUEL).
 * Hay que pasar TODAS las filas (sin `take`): con un límite, los créditos
 * antiguos desaparecen y el piloto aparece debiendo.
 */
import fs from 'fs';
import path from 'path';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Deudas históricas que NO se consideran en el resumen (Santiago, 13-dic-2026).
 * Se ignoran solo mientras el saldo sea exactamente el monto registrado aquí:
 * si cambia (nuevo vuelo, pago parcial, etc.) el piloto vuelve a aparecer.
 */
const IGNORED_HISTORICAL_DEBTS: Record<string, number> = {
  AC: -837215,
  FPRO: -125000, // -319.028 + 194.028 de combustible nov-2021 reasignado desde FP (13-dic-2026)
  RA: -231454,
  'JT / SV': -191500,
  ACPDV: -142386,
  JT: -137640,
  JM: -125000,
  IA: -124000,
  JB: -120200,
  FH: -75000,
  PV: -29469,
  RC: -10536,
  CVA: -1,
};

/** Cuentas propias que no se consideran como saldo de pilotos (Santiago, 13-dic-2026). */
const OWN_ACCOUNTS = new Set(['STRATUS', 'CER', 'SV']);

const num = (v: any): number | null => {
  if (v === null || v === undefined) return null;
  const n = typeof v === 'number' ? v : Number(v.toString());
  return Number.isFinite(n) ? n : null;
};

const parseCsvMoney = (s?: string) => {
  const cleaned = (s || '').trim().replace(/\$/g, '').replace(/\./g, '').replace(',', '.');
  const v = parseFloat(cleaned);
  return Number.isFinite(v) ? v : 0;
};

function readCsvLines(...segments: string[]): string[][] {
  try {
    const p = path.join(process.cwd(), ...segments);
    if (!fs.existsSync(p)) return [];
    return fs
      .readFileSync(p, 'utf-8')
      .split('\n')
      .filter((l) => l.trim())
      .slice(1)
      .map((l) => l.split(';'));
  } catch {
    return [];
  }
}

export type PilotBalance = { code: string; name: string; balance: number; lastMovement: Date | null };

export type PilotBalancesInput = {
  users: { id: number; nombre: string | null; codigo: string | null }[];
  deposits: { monto: any; fecha: Date; User: { codigo: string | null } | null }[];
  fuelTx: { monto: any; createdAt: Date; userId: number | null }[];
  flights: { cliente: string | null; costo: any; fecha: Date }[];
  now?: Date;
};

export function computePilotBalances(input: PilotBalancesInput) {
  const { users, now = new Date() } = input;

  // ── Nombres de piloto por código ──
  const names: Record<string, string> = {};
  for (const [code, name] of readCsvLines('Base de dato pilotos', 'Base de dato pilotos.csv')) {
    const c = (code || '').trim().toUpperCase();
    if (c && name?.trim()) names[c] = name.trim();
  }
  const userById = new Map(users.map((u) => [u.id, u]));
  for (const u of users) {
    const c = (u.codigo || '').trim().toUpperCase();
    if (c && !names[c] && u.nombre) names[c] = u.nombre;
  }

  // ── Saldos por piloto ──
  const deposits: Record<string, number> = {};
  const fuel: Record<string, number> = {};
  const spent: Record<string, number> = {};
  const lastMove: Record<string, Date> = {};
  const touch = (code: string, d: Date) => {
    if (!lastMove[code] || d > lastMove[code]) lastMove[code] = d;
  };

  for (const cols of readCsvLines('Pago pilotos', 'Pago pilotos.csv')) {
    const code = (cols[3] || '').trim().toUpperCase();
    if (code) deposits[code] = (deposits[code] || 0) + parseCsvMoney(cols[2]);
  }
  for (const d of input.deposits) {
    const code = d.User?.codigo?.toUpperCase();
    if (!code) continue;
    deposits[code] = (deposits[code] || 0) + (num(d.monto) || 0);
    touch(code, d.fecha);
  }
  for (const cols of readCsvLines('Combustible', 'Planilla control combustible.csv')) {
    const code = (cols[1] || '').trim().toUpperCase();
    if (code) fuel[code] = (fuel[code] || 0) + parseCsvMoney(cols[3]);
  }
  for (const t of input.fuelTx) {
    const code = (t.userId != null ? userById.get(t.userId) : undefined)?.codigo?.toUpperCase();
    if (!code) continue;
    fuel[code] = (fuel[code] || 0) + (num(t.monto) || 0);
    touch(code, t.createdAt);
  }
  for (const f of input.flights) {
    const code = (f.cliente || '').toUpperCase().trim();
    if (!code) continue;
    spent[code] = (spent[code] || 0) + (num(f.costo) || 0);
    touch(code, f.fecha);
  }

  const codes = new Set([...Object.keys(deposits), ...Object.keys(fuel), ...Object.keys(spent)]);
  const balances = Array.from(codes).map((code) => {
    const balance = Math.round(deposits[code] || 0) - Math.round(spent[code] || 0) + Math.round(fuel[code] || 0);
    return { code, name: names[code] || code, balance, lastMovement: lastMove[code] || null };
  });
  // Reglas de Santiago (13-dic-2026): no se consideran ni se muestran
  //  - cuentas propias (Stratus, Ceres, Santiago Varas),
  //  - créditos de pilotos con más de 1 año sin movimiento,
  //  - deudas históricas (IGNORED_HISTORICAL_DEBTS) mientras no cambien.
  // Todo lo excluido queda en una nota pequeña al final de la sección.
  const sinceInactive = new Date(now.getTime() - 365 * DAY_MS);
  const excludeReason = (b: { code: string; balance: number; lastMovement: Date | null }): string | null => {
    if (OWN_ACCOUNTS.has(b.code)) return 'cuenta propia';
    if (b.balance < 0 && IGNORED_HISTORICAL_DEBTS[b.code] === b.balance) return 'deuda histórica';
    if (b.balance > 0 && (!b.lastMovement || b.lastMovement < sinceInactive)) return 'inactivo >1 año';
    return null;
  };
  const excluded = balances
    .filter((b) => b.balance !== 0 && excludeReason(b))
    .map((b) => ({ ...b, reason: excludeReason(b)! }))
    .sort((a, b) => a.balance - b.balance);
  const considered = balances.filter((b) => !excludeReason(b));
  const negativeBalances = considered.filter((b) => b.balance < 0).sort((a, b) => a.balance - b.balance);
  const positiveBalances = considered.filter((b) => b.balance > 0).sort((a, b) => b.balance - a.balance);
  // "Pend Balance": deudas menos créditos, sin lo excluido (Santiago, 23-dic-2026).
  // Positivo = los pilotos deben; negativo = tienen saldo a favor.
  const netPending = -considered.reduce((sum, b) => sum + b.balance, 0) || 0;

  return { names, deposits, fuel, balances, considered, excluded, negativeBalances, positiveBalances, netPending };
}
