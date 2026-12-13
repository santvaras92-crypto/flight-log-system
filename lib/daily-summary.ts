/**
 * Resumen diario FlightLog (correo ~07:00 CLT).
 *
 * SOLO LECTURA: este módulo no escribe nada en la base de datos.
 *
 * Los cálculos replican los del admin dashboard (app/admin/dashboard/page.tsx
 * y DashboardClient.tsx) para que las cifras del correo coincidan con lo que se
 * ve en pantalla:
 *  - Saldo piloto = depósitos (CSV + BD) − costo vuelos (BD, por código cliente)
 *    + combustible (CSV + Transaction FUEL)  → igual que "Pilot Accounts".
 *  - Próximo aceite / 100 h = mismo criterio TACH (detalle "CAMBIO DE ACEITE" /
 *    "REVISION 100 HRS"), proyección con max(tasa ponderada, tasa anual).
 *  - Compliance AD/DA = mismo semáforo VENCIDO/PROXIMO del dashboard.
 * Si cambias esa lógica en el dashboard, actualiza también aquí.
 */
import fs from 'fs';
import path from 'path';
import { prisma } from '@/lib/prisma';

const TZ = 'America/Santiago';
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
const OIL_INTERVAL = 50;
const HUNDRED_INTERVAL = 100;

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

const tachDiff = (f: { diff_tach: any; tach_inicio: any; tach_fin: any }) => {
  const dt = num(f.diff_tach);
  const ti = num(f.tach_inicio);
  const tf = num(f.tach_fin);
  const d = dt !== null ? dt : ti !== null && tf !== null ? tf - ti : 0;
  return d > 0 ? d : 0;
};

/** Fecha de calendario guardada (vuelos anclados a mediodía UTC) → dd-mm-aaaa. */
export function fmtStoredDate(d: Date | null | undefined): string {
  if (!d) return '—';
  return `${String(d.getUTCDate()).padStart(2, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${d.getUTCFullYear()}`;
}

/** Instante real → fecha en hora de Chile, dd-mm-aaaa. */
export function fmtChileDate(d: Date | null | undefined): string {
  if (!d) return '—';
  const parts = new Intl.DateTimeFormat('es-CL', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric' }).formatToParts(d);
  const g = (t: string) => parts.find((p) => p.type === t)?.value || '';
  return `${g('day')}-${g('month')}-${g('year')}`;
}

export function fmtChileDateTime(d: Date): string {
  return new Intl.DateTimeFormat('es-CL', {
    timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(d);
}

const clp = (n: number) => `${n < 0 ? '-' : ''}$${Math.round(Math.abs(n)).toLocaleString('es-CL')}`;

export type DailySummary = Awaited<ReturnType<typeof buildDailySummary>>;

export async function buildDailySummary(now = new Date()) {
  const since24h = new Date(now.getTime() - DAY_MS);
  const since7d = new Date(now.getTime() - 7 * DAY_MS);

  const [
    users,
    pendingFuel,
    pendingDeposits,
    pendingFlights,
    pendingPilots,
    allFlightsLite,
    allDeposits,
    fuelTx,
    recentFlights,
    flightsYear,
    flights90d,
    aircraft,
    complianceRaw,
  ] = await Promise.all([
    prisma.user.findMany({ select: { id: true, nombre: true, codigo: true, rol: true } }),
    prisma.fuelLog.findMany({ where: { estado: 'PENDIENTE' }, orderBy: { fecha: 'asc' }, include: { User: { select: { nombre: true } } } }),
    prisma.deposit.findMany({ where: { estado: 'PENDIENTE' }, orderBy: { fecha: 'asc' }, include: { User: { select: { nombre: true } } } }),
    prisma.flightSubmission.findMany({
      where: { estado: { in: ['PENDIENTE', 'ESPERANDO_APROBACION', 'REVISION'] } },
      orderBy: { createdAt: 'asc' },
      include: { User: { select: { nombre: true } } },
    }),
    prisma.pilotRegistration.findMany({ where: { estado: 'PENDIENTE' }, orderBy: { createdAt: 'asc' } }),
    prisma.flight.findMany({ select: { cliente: true, costo: true, fecha: true, createdAt: true } }),
    prisma.deposit.findMany({ select: { monto: true, fecha: true, createdAt: true, User: { select: { codigo: true } } } }),
    prisma.transaction.findMany({ where: { tipo: 'FUEL' }, select: { monto: true, createdAt: true, userId: true } }),
    prisma.flight.findMany({
      orderBy: [{ fecha: 'desc' }, { id: 'desc' }],
      take: 5,
      select: {
        id: true, fecha: true, createdAt: true, cliente: true, piloto_raw: true, aircraftId: true,
        hobbs_inicio: true, hobbs_fin: true, diff_hobbs: true, tach_inicio: true, tach_fin: true, diff_tach: true,
        costo: true, detalle: true, aerodromoSalida: true, aerodromoDestino: true,
        airframe_hours: true, engine_hours: true, propeller_hours: true,
      },
    }),
    prisma.flight.findMany({ where: { fecha: { gte: new Date(now.getTime() - 365 * DAY_MS) } }, select: { diff_tach: true, tach_inicio: true, tach_fin: true } }),
    prisma.flight.findMany({ where: { fecha: { gte: new Date(now.getTime() - 90 * DAY_MS) } }, select: { diff_tach: true, tach_inicio: true, tach_fin: true } }),
    prisma.aircraft.findMany({ include: { Component: true } }),
    prisma.complianceDirective.findMany({ where: { aplicabilidad: 'APLICA' }, orderBy: [{ tipo: 'asc' }, { dominio: 'asc' }, { orden: 'asc' }] }),
  ]);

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

  // ── Saldos por piloto (igual que Pilot Accounts) ──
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
  for (const d of allDeposits) {
    const code = d.User?.codigo?.toUpperCase();
    if (!code) continue;
    deposits[code] = (deposits[code] || 0) + (num(d.monto) || 0);
    touch(code, d.fecha);
  }
  for (const cols of readCsvLines('Combustible', 'Planilla control combustible.csv')) {
    const code = (cols[1] || '').trim().toUpperCase();
    if (code) fuel[code] = (fuel[code] || 0) + parseCsvMoney(cols[3]);
  }
  for (const t of fuelTx) {
    const code = userById.get(t.userId)?.codigo?.toUpperCase();
    if (!code) continue;
    fuel[code] = (fuel[code] || 0) + (num(t.monto) || 0);
    touch(code, t.createdAt);
  }
  for (const f of allFlightsLite) {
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
  const movedLast7d = considered
    .filter((b) => b.lastMovement && b.lastMovement >= since7d)
    .sort((a, b) => (b.lastMovement!.getTime() - a.lastMovement!.getTime()));

  // ── Movimientos registrados en las últimas 24 h ──
  const newLast24h = {
    flights: allFlightsLite.filter((f) => f.createdAt >= since24h).length,
    deposits: allDeposits.filter((d) => d.createdAt >= since24h).length,
    fuel: fuelTx.filter((t) => t.createdAt >= since24h).length,
  };

  // ── Contadores actuales y próximas inspecciones (igual que dashboard) ──
  const last = recentFlights[0];
  const currentTach = last ? (num(last.tach_fin) ?? (num(last.tach_inicio) != null && num(last.diff_tach) != null ? num(last.tach_inicio)! + num(last.diff_tach)! : num(last.tach_inicio))) : null;
  const currentHobbs = last ? num(last.hobbs_fin) : null;

  const tachBaseOf = (f: { tach_inicio: any; tach_fin: any; diff_tach: any } | null) => {
    if (!f) return null;
    const ini = num(f.tach_inicio);
    const fin = num(f.tach_fin);
    const diff = num(f.diff_tach);
    return ini != null ? ini : fin != null && diff != null ? fin - diff : null;
  };
  const [lastOilFlight, lastHundredFlight] = await Promise.all([
    prisma.flight.findFirst({
      where: {
        OR: [
          { detalle: { contains: 'CAMBIO DE ACEITE', mode: 'insensitive' } },
          { detalle: { contains: 'REVISION 100 HRS', mode: 'insensitive' } },
          { detalle: { contains: 'REVISION 100 HORAS', mode: 'insensitive' } },
        ],
      },
      orderBy: [{ fecha: 'desc' }, { id: 'desc' }],
      select: { tach_inicio: true, tach_fin: true, diff_tach: true, fecha: true },
    }),
    prisma.flight.findFirst({
      where: { detalle: { contains: 'REVISION 100 HRS', mode: 'insensitive' } },
      orderBy: [{ fecha: 'desc' }, { id: 'desc' }],
      select: { tach_inicio: true, tach_fin: true, diff_tach: true, fecha: true },
    }),
  ]);
  const oilBase = tachBaseOf(lastOilFlight);
  const hundredBase = tachBaseOf(lastHundredFlight);
  const oilUsed = oilBase != null && currentTach != null ? currentTach - oilBase : currentTach != null ? currentTach % OIL_INTERVAL : 0;
  const hundredUsed = hundredBase != null && currentTach != null ? currentTach - hundredBase : currentTach != null ? currentTach % HUNDRED_INTERVAL : 0;
  const oilRemaining = Math.max(0, OIL_INTERVAL - Math.max(0, oilUsed));
  const hundredRemaining = Math.max(0, HUNDRED_INTERVAL - Math.max(0, hundredUsed));

  const tachYear = flightsYear.reduce((s, f) => s + tachDiff(f), 0);
  const tach90 = flights90d.reduce((s, f) => s + tachDiff(f), 0);
  const rateAnnual = tachYear / 365;
  const rate90d = tach90 / 90;
  // Dashboard: weighted = (2·anual + 90d)/3 ; si no hay año usa mezcla 30/60/90 (aquí 90d).
  const weightedRate = rateAnnual > 0 ? (rateAnnual * 2 + rate90d) / 3 : rate90d;
  const predictRate = Math.max(weightedRate, rateAnnual); // conservador, igual que la tarjeta del dashboard

  const projectDate = (remaining: number) => (predictRate > 0 ? new Date(now.getTime() + Math.round(remaining / predictRate) * DAY_MS) : null);

  const inspections = {
    currentTach,
    currentHobbs,
    rateHrsPerMonth: Number((predictRate * 30.44).toFixed(1)),
    oil: {
      remaining: Number(oilRemaining.toFixed(1)),
      nextTach: currentTach != null ? Number((currentTach + oilRemaining).toFixed(1)) : null,
      lastDate: lastOilFlight?.fecha || null,
      projected: projectDate(oilRemaining),
    },
    hundred: {
      remaining: Number(hundredRemaining.toFixed(1)),
      nextTach: currentTach != null ? Number((currentTach + hundredRemaining).toFixed(1)) : null,
      lastDate: lastHundredFlight?.fecha || null,
      projected: projectDate(hundredRemaining),
    },
  };

  // ── Horas por dominio (AIRFRAME / ENGINE / PROPELLER), igual que dashboard ──
  const domainHours: Record<string, { AIRFRAME: number; ENGINE: number; PROPELLER: number }> = {};
  for (const a of aircraft) {
    const lf = await prisma.flight.findFirst({
      where: { aircraftId: a.matricula },
      orderBy: [{ fecha: 'desc' }, { id: 'desc' }],
      select: { airframe_hours: true, engine_hours: true, propeller_hours: true },
    });
    const af = num(lf?.airframe_hours) || 0;
    const ovh = (tipo: string) => num(a.Component.find((c) => c.tipo === tipo)?.last_overhaul_airframe);
    const eng = ovh('ENGINE');
    const prop = ovh('PROPELLER');
    domainHours[a.matricula] = {
      AIRFRAME: af,
      ENGINE: eng != null ? Number((af - eng).toFixed(1)) : num(lf?.engine_hours) || 0,
      PROPELLER: prop != null ? Number((af - prop).toFixed(1)) : num(lf?.propeller_hours) || 0,
    };
  }

  // ── Compliance AD/DA (semáforo igual que dashboard; tasa = weightedRate) ──
  const addMonths = (d: Date, m: number) => {
    const r = new Date(d);
    r.setMonth(r.getMonth() + Math.round(m));
    return r;
  };
  const compliance = complianceRaw
    .filter((d) => !d.alEvento && d.recurrente)
    .map((d) => {
      const dom = d.dominio as 'AIRFRAME' | 'ENGINE' | 'PROPELLER';
      const hrs = domainHours[d.aircraftId]?.[dom] ?? 0;
      const ih = num(d.intervaloHoras);
      const ch = num(d.cumplimientoHoras);
      let remanenteHoras: number | null = null;
      if (ih != null && ch != null) remanenteHoras = Number((ch + ih - hrs).toFixed(1));
      let proximaFecha: Date | null = null;
      let remanenteDias: number | null = null;
      if (d.intervaloMeses != null && d.cumplimientoFecha) {
        proximaFecha = addMonths(new Date(d.cumplimientoFecha), d.intervaloMeses);
        remanenteDias = Math.round((proximaFecha.getTime() - now.getTime()) / DAY_MS);
      }
      const projH = remanenteHoras != null && weightedRate > 0 ? new Date(now.getTime() + (remanenteHoras / weightedRate) * DAY_MS) : null;
      const cands = [projH, proximaFecha].filter((x): x is Date => x != null);
      const fechaEfectiva = cands.length ? new Date(Math.min(...cands.map((x) => x.getTime()))) : null;
      const diasEfectivos = fechaEfectiva ? Math.round((fechaEfectiva.getTime() - now.getTime()) / DAY_MS) : null;
      const hoursOverdue = remanenteHoras != null && remanenteHoras <= 0;
      const hoursSoon = remanenteHoras != null && ih != null && remanenteHoras > 0 && remanenteHoras <= Math.max(ih * 0.1, 25);
      const calOverdue = remanenteDias != null && remanenteDias <= 0;
      const calSoon = remanenteDias != null && remanenteDias > 0 && remanenteDias <= 90;
      const estado = hoursOverdue || calOverdue ? 'VENCIDO' : hoursSoon || calSoon ? 'PROXIMO' : 'OK';
      return {
        tipo: d.tipo, numero: d.numero, descripcion: d.descripcion, estado,
        remanenteHoras, remanenteDias, fechaEfectiva, diasEfectivos,
      };
    })
    .filter((c) => c.estado !== 'OK')
    .sort((a, b) => (a.diasEfectivos ?? 1e9) - (b.diasEfectivos ?? 1e9));

  return {
    generatedAt: now,
    pending: {
      flights: pendingFlights.map((s) => ({ id: s.id, piloto: s.User?.nombre || '—', fecha: s.fechaVuelo, estado: s.estado, hobbsFinal: num(s.hobbsFinal), tachFinal: num(s.tachFinal), creado: s.createdAt })),
      deposits: pendingDeposits.map((d) => ({ id: d.id, piloto: d.User?.nombre || '—', fecha: d.fecha, monto: num(d.monto) || 0, creado: d.createdAt })),
      fuel: pendingFuel.map((f) => ({ id: f.id, piloto: f.User?.nombre || '—', fecha: f.fecha, litros: num(f.litros) || 0, monto: num(f.monto) || 0, creado: f.createdAt })),
      pilots: pendingPilots.map((p) => ({ id: p.id, nombre: `${p.nombre} ${p.apellido}`.trim(), creado: p.createdAt })),
    },
    newLast24h,
    negativeBalances,
    positiveBalances,
    excluded,
    movedLast7d,
    recentFlights: recentFlights.map((f) => {
      const code = (f.cliente || '').toUpperCase().trim();
      return {
        id: f.id,
        fecha: f.fecha,
        piloto: names[code] || f.piloto_raw || code || '—',
        ruta: [f.aerodromoSalida, f.aerodromoDestino].filter(Boolean).join('→'),
        hobbs: `${num(f.hobbs_inicio) ?? '—'} → ${num(f.hobbs_fin) ?? '—'}`,
        tach: `${num(f.tach_inicio) ?? '—'} → ${num(f.tach_fin) ?? '—'}`,
        diffHobbs: num(f.diff_hobbs) != null ? Number(num(f.diff_hobbs)!.toFixed(1)) : null,
        diffTach: num(f.diff_tach) != null ? Number(num(f.diff_tach)!.toFixed(1)) : null,
        costo: num(f.costo) || 0,
        detalle: f.detalle || '',
      };
    }),
    inspections,
    compliance,
  };
}

// ───────────────────────── Render ─────────────────────────

const esc = (s: any) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

const MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

/** Asunto fijo y fácil de buscar: "FlightLog – Resumen diario 13-dic-2026". */
export function dailySummarySubject(now = new Date()) {
  const [d, m, y] = fmtChileDate(now).split('-');
  return `FlightLog – Resumen diario ${d}-${MONTHS[Number(m) - 1]}-${y}`;
}

export function renderDailySummaryText(s: DailySummary): string {
  const L: string[] = [];
  const p = s.pending;
  const totalPend = p.flights.length + p.deposits.length + p.fuel.length + p.pilots.length;
  L.push(`FLIGHTLOG CC-AQI – RESUMEN DIARIO (generado ${fmtChileDateTime(s.generatedAt)} CLT)`);
  L.push('');
  L.push(`PENDIENTES POR APROBAR: ${totalPend}`);
  L.push(`- Vuelos: ${p.flights.length}`);
  p.flights.forEach((f) => L.push(`  · #${f.id} ${f.piloto} vuelo ${fmtStoredDate(f.fecha)} Hobbs fin ${f.hobbsFinal ?? '—'} TACH fin ${f.tachFinal ?? '—'} (${f.estado})`));
  L.push(`- Depósitos: ${p.deposits.length}`);
  p.deposits.forEach((d) => L.push(`  · #${d.id} ${d.piloto} ${fmtStoredDate(d.fecha)} ${clp(d.monto)}`));
  L.push(`- Combustible: ${p.fuel.length}`);
  p.fuel.forEach((f) => L.push(`  · #${f.id} ${f.piloto} ${fmtStoredDate(f.fecha)} ${f.litros} L ${clp(f.monto)}`));
  L.push(`- Pilotos (inscripciones): ${p.pilots.length}`);
  p.pilots.forEach((x) => L.push(`  · #${x.id} ${x.nombre} (${fmtChileDate(x.creado)})`));
  L.push('');
  L.push(`REGISTRADO ÚLTIMAS 24 H: vuelos ${s.newLast24h.flights}, depósitos ${s.newLast24h.deposits}, combustible ${s.newLast24h.fuel}`);
  L.push('');
  const i = s.inspections;
  L.push(`CONTADORES: TACH ${i.currentTach ?? '—'} · Hobbs ${i.currentHobbs ?? '—'} · uso proyectado ${i.rateHrsPerMonth} h TACH/mes`);
  L.push(`ACEITE: faltan ${i.oil.remaining} h → TACH ${i.oil.nextTach ?? '—'} · proyectado ${fmtChileDate(i.oil.projected)}`);
  L.push(`100 H: faltan ${i.hundred.remaining} h → TACH ${i.hundred.nextTach ?? '—'} · proyectado ${fmtChileDate(i.hundred.projected)}`);
  L.push('');
  L.push(`COMPLIANCE AD/DA (vencidas o próximas): ${s.compliance.length}`);
  s.compliance.forEach((c) => L.push(`  · [${c.estado}] ${c.tipo} ${c.numero} – ${c.descripcion.slice(0, 80)} · vence ${fmtChileDate(c.fechaEfectiva)}${c.remanenteHoras != null ? ` / ${c.remanenteHoras} h` : ''}`));
  L.push('');
  L.push('ÚLTIMOS VUELOS:');
  s.recentFlights.forEach((f) => L.push(`  · ${fmtStoredDate(f.fecha)} ${f.piloto} ${f.ruta} Hobbs ${f.hobbs} (${f.diffHobbs ?? '—'}) TACH ${f.tach} (${f.diffTach ?? '—'}) ${clp(f.costo)}${f.detalle ? ` – ${f.detalle}` : ''}`));
  L.push('');
  L.push('SALDOS CON MOVIMIENTO ÚLTIMOS 7 DÍAS:');
  if (!s.movedLast7d.length) L.push('  (ninguno)');
  s.movedLast7d.forEach((b) => L.push(`  · ${b.name} (${b.code}) ${clp(b.balance)} · últ. mov. ${fmtStoredDate(b.lastMovement)}`));
  L.push('');
  L.push(`SALDOS NEGATIVOS (deuda) – ${s.negativeBalances.length} pilotos, total ${clp(s.negativeBalances.reduce((a, b) => a + b.balance, 0))}:`);
  s.negativeBalances.forEach((b) => L.push(`  · ${b.name} (${b.code}) ${clp(b.balance)} · últ. mov. ${fmtStoredDate(b.lastMovement)}`));
  if (!s.negativeBalances.length) L.push('  (ninguno)');
  L.push('');
  L.push('SALDOS A FAVOR (crédito del piloto):');
  if (!s.positiveBalances.length) L.push('  (ninguno)');
  s.positiveBalances.forEach((b) => L.push(`  · ${b.name} (${b.code}) ${clp(b.balance)} · últ. mov. ${fmtStoredDate(b.lastMovement)}`));
  L.push('');
  L.push(`No considerados (${s.excluded.length}): ${s.excluded.map((b) => `${b.name} ${clp(b.balance)} (${b.reason})`).join('; ') || 'ninguno'}.`);
  L.push('');
  L.push('Saldo 0 = al día. Negativo = deuda del piloto. Mismo cálculo que Pilot Accounts del dashboard.');
  return L.join('\n');
}

export function renderDailySummaryHtml(s: DailySummary): string {
  const p = s.pending;
  const totalPend = p.flights.length + p.deposits.length + p.fuel.length + p.pilots.length;
  const i = s.inspections;
  const th = (cols: string[]) => `<tr>${cols.map((c) => `<th style="text-align:left;padding:4px 8px;border-bottom:1px solid #ccc;background:#f3f6fa;font-size:12px">${c}</th>`).join('')}</tr>`;
  const tr = (cols: any[]) => `<tr>${cols.map((c) => `<td style="padding:4px 8px;border-bottom:1px solid #eee;font-size:13px">${esc(c)}</td>`).join('')}</tr>`;
  const table = (head: string[], rows: any[][]) =>
    rows.length ? `<table style="border-collapse:collapse;width:100%;margin:6px 0 14px">${th(head)}${rows.map(tr).join('')}</table>` : '<p style="color:#666;margin:4px 0 14px">Ninguno.</p>';
  const h2 = (t: string) => `<h2 style="font-size:16px;color:#1F4E78;border-bottom:2px solid #e0e0e0;padding-bottom:4px;margin:22px 0 8px">${t}</h2>`;

  return `<!DOCTYPE html><html><body style="font-family:Arial,sans-serif;color:#222;max-width:760px;margin:0 auto;padding:16px">
<h1 style="font-size:20px;margin:0">✈️ FlightLog CC-AQI – Resumen diario</h1>
<p style="color:#666;margin:4px 0 16px">Generado ${esc(fmtChileDateTime(s.generatedAt))} (hora Chile)</p>

${h2(`Pendientes por aprobar: ${totalPend}`)}
<p style="margin:4px 0">Vuelos <b>${p.flights.length}</b> · Depósitos <b>${p.deposits.length}</b> · Combustible <b>${p.fuel.length}</b> · Pilotos <b>${p.pilots.length}</b></p>
${p.flights.length ? table(['#', 'Piloto', 'Fecha vuelo', 'Hobbs fin', 'TACH fin', 'Estado'], p.flights.map((f) => [f.id, f.piloto, fmtStoredDate(f.fecha), f.hobbsFinal ?? '—', f.tachFinal ?? '—', f.estado])) : ''}
${p.deposits.length ? table(['#', 'Piloto', 'Fecha', 'Monto'], p.deposits.map((d) => [d.id, d.piloto, fmtStoredDate(d.fecha), clp(d.monto)])) : ''}
${p.fuel.length ? table(['#', 'Piloto', 'Fecha', 'Litros', 'Monto'], p.fuel.map((f) => [f.id, f.piloto, fmtStoredDate(f.fecha), f.litros, clp(f.monto)])) : ''}
${p.pilots.length ? table(['#', 'Nombre', 'Solicitado'], p.pilots.map((x) => [x.id, x.nombre, fmtChileDate(x.creado)])) : ''}
<p style="color:#666;font-size:12px;margin:4px 0">Registrado en las últimas 24 h: vuelos ${s.newLast24h.flights}, depósitos ${s.newLast24h.deposits}, combustible ${s.newLast24h.fuel}.</p>

${h2('Contadores e inspecciones')}
${table(['Ítem', 'Valor'], [
  ['TACH actual', i.currentTach ?? '—'],
  ['Hobbs actual', i.currentHobbs ?? '—'],
  ['Uso proyectado', `${i.rateHrsPerMonth} h TACH/mes`],
  ['Cambio de aceite', `faltan ${i.oil.remaining} h → TACH ${i.oil.nextTach ?? '—'} · proyectado ${fmtChileDate(i.oil.projected)} (último ${fmtStoredDate(i.oil.lastDate)})`],
  ['Inspección 100 h', `faltan ${i.hundred.remaining} h → TACH ${i.hundred.nextTach ?? '—'} · proyectado ${fmtChileDate(i.hundred.projected)} (última ${fmtStoredDate(i.hundred.lastDate)})`],
])}

${h2(`Compliance AD/DA vencidas o próximas: ${s.compliance.length}`)}
${table(['Estado', 'Directiva', 'Descripción', 'Vence', 'Rem. h'], s.compliance.map((c) => [c.estado, `${c.tipo} ${c.numero}`, c.descripcion.slice(0, 90), fmtChileDate(c.fechaEfectiva), c.remanenteHoras ?? '—']))}

${h2('Últimos vuelos')}
${table(['Fecha', 'Piloto', 'Ruta', 'Hobbs', 'TACH', 'Costo', 'Detalle'], s.recentFlights.map((f) => [fmtStoredDate(f.fecha), f.piloto, f.ruta || '—', `${f.hobbs} (${f.diffHobbs ?? '—'})`, `${f.tach} (${f.diffTach ?? '—'})`, clp(f.costo), f.detalle]))}

${h2('Saldos con movimiento en los últimos 7 días')}
${table(['Piloto', 'Código', 'Saldo', 'Últ. movimiento'], s.movedLast7d.map((b) => [b.name, b.code, clp(b.balance), fmtStoredDate(b.lastMovement)]))}

${h2(`Saldos negativos (deuda): ${s.negativeBalances.length} · total ${clp(s.negativeBalances.reduce((a, b) => a + b.balance, 0))}`)}
${table(['Piloto', 'Código', 'Saldo', 'Últ. movimiento'], s.negativeBalances.map((b) => [b.name, b.code, clp(b.balance), fmtStoredDate(b.lastMovement)]))}

${h2(`Saldos a favor (crédito): ${s.positiveBalances.length}`)}
${table(['Piloto', 'Código', 'Saldo', 'Últ. movimiento'], s.positiveBalances.map((b) => [b.name, b.code, clp(b.balance), fmtStoredDate(b.lastMovement)]))}
<p style="color:#888;font-size:11px;margin:4px 0">No considerados (${s.excluded.length}): ${esc(s.excluded.map((b) => `${b.name} ${clp(b.balance)} (${b.reason})`).join('; ') || 'ninguno')}. Las deudas históricas reaparecen si su saldo cambia.</p>

<p style="color:#888;font-size:11px;margin-top:24px">Saldo 0 = al día; negativo = deuda del piloto. Cálculos iguales a los del admin dashboard (Pilot Accounts, Next Inspections, Compliance). Correo automático de solo lectura.<br>
<a href="https://flight-log-system-production.up.railway.app/admin/dashboard">Abrir dashboard</a> · <a href="https://flight-log-system-production.up.railway.app/admin/validacion">Validación</a></p>
</body></html>`;
}
