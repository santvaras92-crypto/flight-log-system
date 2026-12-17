import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { redirect } from "next/navigation";
import PilotDashboardClient from "./ui/PilotDashboardClient";
import fs from "fs";
import path from "path";

export const revalidate = 0;

export default async function PilotDashboardPage({
  searchParams,
}: {
  searchParams?: { viewAs?: string };
}) {
  const session = await getServerSession(authOptions);
  const role = (session as any)?.role;
  const isAdmin = role === "ADMIN";

  if (!session || (role !== "PILOTO" && !isAdmin)) {
    redirect("/login");
  }

  // "View as pilot": an ADMIN can inspect any pilot's dashboard (read-only
  // context — all mutations remain admin-gated server-side). Pilots always
  // see themselves; the viewAs param is ignored for non-admins.
  const viewAsId = isAdmin && searchParams?.viewAs ? parseInt(searchParams.viewAs) : NaN;
  if (isAdmin && (!viewAsId || isNaN(viewAsId))) {
    // Admin without a target — nothing to show here.
    redirect("/admin/dashboard");
  }

  const userId = isAdmin ? viewAsId : parseInt((session as any).userId);
  
  // Todas las consultas van en paralelo (antes eran ~14 viajes secuenciales a la DB).
  const now = new Date();
  const oneYearAgo = new Date(now.getTime() - 365 * 24 * 60 * 60 * 1000);
  const sep9_2020 = new Date('2020-09-09');

  // Get the logged-in pilot's data
  const pilotPromise = prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      nombre: true,
      codigo: true,
      email: true,
      saldo_cuenta: true,
      tarifa_hora: true,
      fechaNacimiento: true,
      licencia: true,
      telefono: true,
    }
  });

  // Get all flights for this pilot (only by pilotoId to match admin dashboard)
  const pilotFlightsPromise = prisma.flight.findMany({
    where: {
      pilotoId: userId
    },
    orderBy: [{ fecha: 'desc' }, { createdAt: 'desc' }],
    select: {
      id: true,
      fecha: true,
      createdAt: true,
      hobbs_inicio: true,
      hobbs_fin: true,
      tach_inicio: true,
      tach_fin: true,
      diff_hobbs: true,
      diff_tach: true,
      costo: true,
      tarifa: true,
      instructor_rate: true,
      copiloto: true,
      cliente: true,
      instructor: true,
      detalle: true,
      aircraftId: true,
      piloto_raw: true,
      pilotoId: true,
      aerodromoSalida: true,
      aerodromoDestino: true,
      EngineMonitorFlights: { where: { isGroundRun: false }, select: { id: true } },
    }
  });

  // Get deposits for this pilot
  const pilotDepositsPromise = prisma.deposit.findMany({
    where: { userId: userId },
    orderBy: { fecha: 'desc' },
    select: {
      id: true,
      fecha: true,
      monto: true,
      detalle: true,
    }
  });

  // Get fuel logs for this pilot
  const pilotFuelLogsPromise = prisma.fuelLog.findMany({
    where: { userId: userId },
    orderBy: { fecha: 'desc' },
    select: {
      id: true,
      fecha: true,
      litros: true,
      monto: true,
      detalle: true,
    }
  });

  // Compute Next Inspections (Oil Change and 100-hour) - same logic as admin dashboard
  const OIL_INTERVAL = 50;
  const INSPECT_100_INTERVAL = 100;

  const toNumber = (v: any) => {
    if (v === null || v === undefined) return null;
    if (typeof v === 'number') return v;
    if (typeof v === 'object' && v !== null && 'toNumber' in v && typeof (v as any).toNumber === 'function') {
      try { return (v as any).toNumber(); } catch { return Number(v as any) || null; }
    }
    const n = Number(v);
    return isNaN(n) ? null : n;
  };

  const getCurrentTach = async (): Promise<number | null> => {
    const latest = await prisma.flight.findFirst({
      orderBy: [{ fecha: 'desc' }, { id: 'desc' }],
      select: { tach_fin: true, tach_inicio: true, diff_tach: true }
    });
    if (!latest) return null;
    const fin = toNumber(latest.tach_fin);
    const ini = toNumber(latest.tach_inicio);
    const diff = toNumber(latest.diff_tach);
    if (fin != null) return fin;
    if (ini != null && diff != null) return ini + diff;
    return ini;
  };

  const getLastTachForDetalle = async (keyword: string): Promise<{ tach: number; fecha: Date } | null> => {
    const flight = await prisma.flight.findFirst({
      where: { detalle: { contains: keyword, mode: 'insensitive' } },
      orderBy: [{ fecha: 'desc' }, { id: 'desc' }],
      select: { tach_inicio: true, tach_fin: true, diff_tach: true, fecha: true }
    });
    if (!flight) return null;
    const ini = toNumber(flight.tach_inicio);
    const fin = toNumber(flight.tach_fin);
    const diff = toNumber(flight.diff_tach);
    const tach = ini != null ? ini : (fin != null && diff != null ? fin - diff : null);
    return tach != null ? { tach, fecha: flight.fecha } : null;
  };

  // Oil change is also done during 100hr inspections, so find the most recent of either
  const getLastOilChangeTach = async (): Promise<{ tach: number; fecha: Date } | null> => {
    const flights = await prisma.flight.findMany({
      where: {
        OR: [
          { detalle: { contains: 'CAMBIO DE ACEITE', mode: 'insensitive' } },
          { detalle: { contains: 'REVISION 100 HRS', mode: 'insensitive' } },
          { detalle: { contains: 'REVISION 100 HORAS', mode: 'insensitive' } },
        ]
      },
      orderBy: [{ fecha: 'desc' }, { id: 'desc' }],
      take: 1,
      select: { tach_inicio: true, tach_fin: true, diff_tach: true, fecha: true }
    });
    if (flights.length === 0) return null;
    const flight = flights[0];
    const ini = toNumber(flight.tach_inicio);
    const fin = toNumber(flight.tach_fin);
    const diff = toNumber(flight.diff_tach);
    const tach = ini != null ? ini : (fin != null && diff != null ? fin - diff : null);
    return tach != null ? { tach, fecha: flight.fecha } : null;
  };

  // Aircraft-wide data (fuel rate since Sep 9, 2020 and the last 365 days of flights)
  const dbFuelSinceSepPromise = prisma.fuelLog.findMany({
    where: { fecha: { gte: sep9_2020 } },
    select: { litros: true, fecha: true }
  });
  const allFlightsSinceSepPromise = prisma.flight.findMany({
    where: { fecha: { gte: sep9_2020 } },
    select: { hobbs_inicio: true, hobbs_fin: true, diff_hobbs: true }
  });
  const flightsThisYearPromise = prisma.flight.findMany({
    where: { fecha: { gte: oneYearAgo } },
    select: { diff_tach: true, tach_inicio: true, tach_fin: true, diff_hobbs: true, fecha: true }
  });

  const [
    pilot,
    pilotFlights,
    pilotDeposits,
    pilotFuelLogs,
    currentTach,
    lastOil,
    lastHundred,
    dbFuelSinceSep,
    allFlightsSinceSep,
    flightsThisYear,
  ] = await Promise.all([
    pilotPromise,
    pilotFlightsPromise,
    pilotDepositsPromise,
    pilotFuelLogsPromise,
    getCurrentTach(),
    getLastOilChangeTach(),
    getLastTachForDetalle('REVISION 100 HRS'),
    dbFuelSinceSepPromise,
    allFlightsSinceSepPromise,
    flightsThisYearPromise,
  ]);

  if (!pilot) {
    redirect("/login");
  }

  const pilotCode = (pilot.codigo || '').toUpperCase();
  const oilTachBase = lastOil?.tach ?? null;
  const inspectTachBase = lastHundred?.tach ?? null;

  const oilUsed = oilTachBase != null && currentTach != null ? (currentTach - oilTachBase) : (currentTach != null ? (currentTach % OIL_INTERVAL) : 0);
  const inspectUsed = inspectTachBase != null && currentTach != null ? (currentTach - inspectTachBase) : (currentTach != null ? (currentTach % INSPECT_100_INTERVAL) : 0);

  const oilChangeRemaining = Math.max(0, OIL_INTERVAL - (oilUsed < 0 ? 0 : oilUsed));
  const hundredHourRemaining = Math.max(0, INSPECT_100_INTERVAL - (inspectUsed < 0 ? 0 : inspectUsed));

  // === PREDICTIVE STATISTICS (same as admin dashboard) ===
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const sixtyDaysAgo = new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000);
  const ninetyDaysAgo = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);
  const prevThirtyStart = new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000);
  const prevThirtyEnd = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

  // Same windows as before, filtered in memory from the 365-day query (one round trip instead of five)
  const flights30d = flightsThisYear.filter(f => f.fecha >= thirtyDaysAgo);
  const flights60d = flightsThisYear.filter(f => f.fecha >= sixtyDaysAgo);
  const flights90d = flightsThisYear.filter(f => f.fecha >= ninetyDaysAgo);
  const flightsPrev30d = flightsThisYear.filter(f => f.fecha >= prevThirtyStart && f.fecha < prevThirtyEnd);
  
  const computeTachHours = (flights: { diff_tach: any; tach_inicio: any; tach_fin: any }[]) => {
    let sum = 0;
    for (const f of flights) {
      const dt = toNumber(f.diff_tach);
      const ti = toNumber(f.tach_inicio);
      const tf = toNumber(f.tach_fin);
      const d = dt !== null ? dt : (ti !== null && tf !== null ? (tf - ti) : 0);
      if (!isNaN(d) && d > 0) sum += d;
    }
    return sum;
  };
  
  const hours30d = computeTachHours(flights30d);
  const hours60d = computeTachHours(flights60d);
  const hours90d = computeTachHours(flights90d);
  const hoursPrev30d = computeTachHours(flightsPrev30d);
  
  // Calculate HOBBS/TACH ratio from last 365 days
  const tachThisYear = computeTachHours(flightsThisYear);
  let hobbsThisYear = 0;
  for (const f of flightsThisYear) {
    const dh = toNumber((f as any).diff_hobbs);
    if (dh !== null && !isNaN(dh) && dh > 0) hobbsThisYear += dh;
  }
  const hobbsTachRatio = tachThisYear > 0 ? hobbsThisYear / tachThisYear : 1.25;
  
  const rate30d = hours30d / 30;
  const rate60d = hours60d / 60;
  const rate90d = hours90d / 90;
  const ratePrev30d = hoursPrev30d / 30;
  
  const weightedRate = (rate30d * 3 + rate60d * 2 + rate90d * 1) / 6;
  const trend = ratePrev30d > 0 ? ((rate30d - ratePrev30d) / ratePrev30d) * 100 : 0;
  
  // Standard deviation
  const flightsByDay = new Map<string, number>();
  for (const f of flights30d) {
    const dateKey = f.fecha instanceof Date ? f.fecha.toISOString().slice(0, 10) : String(f.fecha).slice(0, 10);
    const dt = toNumber(f.diff_tach);
    const ti = toNumber(f.tach_inicio);
    const tf = toNumber(f.tach_fin);
    const d = dt !== null ? dt : (ti !== null && tf !== null ? (tf - ti) : 0);
    flightsByDay.set(dateKey, (flightsByDay.get(dateKey) || 0) + (d > 0 ? d : 0));
  }
  const dailyHours: number[] = [];
  for (let i = 0; i < 30; i++) {
    const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000);
    const dateKey = d.toISOString().slice(0, 10);
    dailyHours.push(flightsByDay.get(dateKey) || 0);
  }
  const mean = dailyHours.reduce((a, b) => a + b, 0) / dailyHours.length;
  const variance = dailyHours.reduce((sum, h) => sum + Math.pow(h - mean, 2), 0) / dailyHours.length;
  const stdDev = Math.sqrt(variance);

  // Global Fuel Rate calculation (same as admin dashboard - aircraft-wide, not pilot-specific)
  // Get total fuel consumed since Sep 9, 2020 from CSV
  let globalFuelLitros = 0;
  try {
    const fuelPath = path.join(process.cwd(), 'Combustible', 'Planilla control combustible.csv');
    if (fs.existsSync(fuelPath)) {
      const content = fs.readFileSync(fuelPath, 'utf-8');
      const lines = content.split('\n').filter(l => l.trim());
      for (let i = 1; i < lines.length; i++) {
        const parts = lines[i].split(';');
        const dateStr = (parts[0] || '').trim();
        if (!dateStr) continue;
        const dateParts = dateStr.split('-');
        if (dateParts.length !== 3) continue;
        const day = parseInt(dateParts[0]);
        const month = parseInt(dateParts[1]);
        let year = parseInt(dateParts[2]);
        if (year < 100) year = year < 50 ? 2000 + year : 1900 + year;
        const fuelDate = new Date(year, month - 1, day);
        if (fuelDate >= sep9_2020) {
          const litrosStr = (parts[2] || '').trim().replace(',', '.');
          const litros = parseFloat(litrosStr);
          if (!isNaN(litros) && litros > 0) {
            globalFuelLitros += litros;
          }
        }
      }
    }
  } catch {}
  
  // Add DB fuel logs since Sep 9, 2020
  const dbFuelLatest = dbFuelSinceSep.length > 0 ? dbFuelSinceSep.reduce((max, f) => f.fecha > max ? f.fecha : max, sep9_2020) : null;
  // Only add DB fuel if it's after CSV data
  if (dbFuelLatest) {
    for (const f of dbFuelSinceSep) {
      globalFuelLitros += Number(f.litros) || 0;
    }
  }
  
  // Get total hours since Sep 9, 2020 (all flights, not just this pilot)
  const globalHoursSinceSep = allFlightsSinceSep.reduce((sum, f) => {
    const dh = toNumber(f.diff_hobbs);
    const hi = toNumber(f.hobbs_inicio);
    const hf = toNumber(f.hobbs_fin);
    const d = dh !== null ? dh : (hi !== null && hf !== null ? (hf - hi) : 0);
    return sum + (d > 0 ? d : 0);
  }, 0);
  
  // Apply 10% idle adjustment
  const effectiveHours = globalHoursSinceSep > 0 ? globalHoursSinceSep * 0.9 : 0;
  const fuelRateLph = effectiveHours > 0 ? Number((globalFuelLitros / effectiveHours).toFixed(2)) : 0;
  const fuelRateGph = fuelRateLph > 0 ? Number((fuelRateLph / 3.78541).toFixed(2)) : 0;

  // Read CSV deposits for this pilot code
  let csvDeposits: { fecha: string; descripcion: string; monto: number }[] = [];
  try {
    const depositsPath = path.join(process.cwd(), 'Pago pilotos', 'Pago pilotos.csv');
    if (fs.existsSync(depositsPath)) {
      const content = fs.readFileSync(depositsPath, 'utf-8');
      const lines = content.split('\n').filter(l => l.trim());
      for (let i = 1; i < lines.length; i++) {
        const parts = lines[i].split(';');
        const code = (parts[3] || '').trim().toUpperCase();
        if (code !== pilotCode) continue;
        const fecha = (parts[0] || '').trim();
        const descripcion = (parts[1] || '').trim();
        const montoStr = (parts[2] || '').trim();
        const cleaned = montoStr.replace(/\$/g, '').replace(/\./g, '').replace(',', '.');
        const monto = parseFloat(cleaned) || 0;
        csvDeposits.push({ fecha, descripcion, monto });
      }
    }
  } catch {}

  // Read CSV fuel for this pilot code
  let csvFuel: { fecha: string; litros: number; monto: number }[] = [];
  try {
    const fuelPath = path.join(process.cwd(), 'Combustible', 'Planilla control combustible.csv');
    if (fs.existsSync(fuelPath)) {
      const content = fs.readFileSync(fuelPath, 'utf-8');
      const lines = content.split('\n').filter(l => l.trim());
      for (let i = 1; i < lines.length; i++) {
        const parts = lines[i].split(';');
        const code = (parts[1] || '').trim().toUpperCase();
        if (code !== pilotCode) continue;
        const fecha = (parts[0] || '').trim();
        const litrosStr = (parts[2] || '').trim().replace(',', '.');
        const montoStr = (parts[3] || '').trim();
        const litros = parseFloat(litrosStr) || 0;
        const cleaned = montoStr.replace(/\$/g, '').replace(/\./g, '').replace(',', '.');
        const monto = parseFloat(cleaned) || 0;
        csvFuel.push({ fecha, litros, monto });
      }
    }
  } catch {}

  // Calculate totals

  const totalFlightHours = pilotFlights.reduce((sum, f) => sum + (Number(f.diff_hobbs) || 0), 0);
  const totalFlightCost = pilotFlights.reduce((sum, f) => sum + (Number(f.costo) || 0), 0);
  const totalDepositsDB = pilotDeposits.reduce((sum, d) => sum + (Number(d.monto) || 0), 0);
  const totalDepositsCSV = csvDeposits.reduce((sum, d) => sum + d.monto, 0);
  const totalDeposits = totalDepositsDB + totalDepositsCSV;
  const totalFuelDB = pilotFuelLogs.reduce((sum, f) => sum + (Number(f.monto) || 0), 0);
  const totalFuelCSV = csvFuel.reduce((sum, f) => sum + f.monto, 0);
  const totalFuel = totalFuelDB + totalFuelCSV;

  // Balance = Deposits - Flight Costs - Fuel (igual que Flight Log Entries)
  // Balance = Deposits - Flight Costs + Fuel (créditos de combustible suman al balance)
  const balance = totalDeposits - totalFlightCost + totalFuel;

  // This month stats
  const firstDayOfMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
  const thisMonthFlights = pilotFlights.filter(f => new Date(f.fecha) >= firstDayOfMonth);
  const thisMonthHours = thisMonthFlights.reduce((sum, f) => sum + (Number(f.diff_hobbs) || 0), 0);

  // Average flight time
  const avgFlightTime = pilotFlights.length > 0 ? totalFlightHours / pilotFlights.length : 0;

  // === PILOT ACTIVITY STATS ===
  // Calculate pilot's personal flight frequency and trends
  const pilotFlights30d = pilotFlights.filter(f => new Date(f.fecha) >= thirtyDaysAgo).length;
  const pilotFlightsPrev30d = pilotFlights.filter(f => {
    const d = new Date(f.fecha);
    return d >= prevThirtyStart && d < prevThirtyEnd;
  }).length;
  
  // Last flight date
  const lastFlight = pilotFlights.length > 0 ? pilotFlights[0] : null;
  const daysSinceLastFlight = lastFlight 
    ? Math.floor((now.getTime() - new Date(lastFlight.fecha).getTime()) / (1000 * 60 * 60 * 24))
    : null;
  
  // Flights this year (for this pilot)
  const firstDayOfYear = new Date(now.getFullYear(), 0, 1);
  const pilotFlightsThisYear = pilotFlights.filter(f => new Date(f.fecha) >= firstDayOfYear).length;
  
  // Calculate pilot's months of activity (from first flight to now)
  const firstFlightDate = pilotFlights.length > 0 
    ? new Date(pilotFlights[pilotFlights.length - 1].fecha) 
    : now;
  const monthsActive = Math.max(1, Math.ceil((now.getTime() - firstFlightDate.getTime()) / (1000 * 60 * 60 * 24 * 30)));
  
  // Flights per month average
  const flightsPerMonth = pilotFlights.length / monthsActive;
  
  // Average days between flights
  const avgDaysBetweenFlights = pilotFlights.length > 1 
    ? Math.round((now.getTime() - firstFlightDate.getTime()) / (1000 * 60 * 60 * 24) / pilotFlights.length)
    : 0;
  
  // Activity trend (compare last 30 days vs previous 30 days)
  const activityTrend = pilotFlightsPrev30d > 0 
    ? ((pilotFlights30d - pilotFlightsPrev30d) / pilotFlightsPrev30d) * 100
    : (pilotFlights30d > 0 ? 100 : 0); // If no prev flights but has current, show +100%

  // Hours and flights for last 3 and 6 months
  const threeMonthsAgo = new Date(now);
  threeMonthsAgo.setMonth(threeMonthsAgo.getMonth() - 3);
  const sixMonthsAgo = new Date(now);
  sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);
  
  const flights3Months = pilotFlights.filter(f => new Date(f.fecha) >= threeMonthsAgo);
  const flights6Months = pilotFlights.filter(f => new Date(f.fecha) >= sixMonthsAgo);
  
  const hours3Months = flights3Months.reduce((sum, f) => sum + (Number(f.diff_hobbs) || 0), 0);
  const hours6Months = flights6Months.reduce((sum, f) => sum + (Number(f.diff_hobbs) || 0), 0);

  const data = {
    pilot: {
      id: pilot.id,
      nombre: pilot.nombre,
      codigo: pilot.codigo,
      email: pilot.email,
      saldo_cuenta: Number(pilot.saldo_cuenta),
      tarifa_hora: Number(pilot.tarifa_hora),
    },
    flights: pilotFlights.map(f => ({
      ...f,
      fecha: f.fecha.toISOString(),
      hobbs_inicio: Number(f.hobbs_inicio),
      hobbs_fin: Number(f.hobbs_fin),
      tach_inicio: Number(f.tach_inicio),
      tach_fin: Number(f.tach_fin),
      diff_hobbs: Number(f.diff_hobbs),
      diff_tach: Number(f.diff_tach),
      costo: Number(f.costo),
      tarifa: f.tarifa ? Number(f.tarifa) : null,
      instructor_rate: f.instructor_rate ? Number(f.instructor_rate) : null,
      engineFlightIds: f.EngineMonitorFlights.map(e => e.id),
      EngineMonitorFlights: undefined,
    })),
    deposits: {
      db: pilotDeposits.map(d => ({
        id: d.id,
        fecha: d.fecha.toISOString(),
        monto: Number(d.monto),
        detalle: d.detalle,
      })),
      csv: csvDeposits,
    },
    fuel: {
      db: pilotFuelLogs.map(f => ({
        id: f.id,
        fecha: f.fecha.toISOString(),
        litros: Number(f.litros),
        monto: Number(f.monto),
        detalle: f.detalle,
      })),
      csv: csvFuel,
    },
    metrics: {
      totalFlights: pilotFlights.length,
      totalHours: Number(totalFlightHours.toFixed(1)),
      totalCost: totalFlightCost,
      totalDeposits: totalDeposits,
      totalFuel: totalFuel,
      balance: balance,
      thisMonthFlights: thisMonthFlights.length,
      thisMonthHours: Number(thisMonthHours.toFixed(1)),
      avgFlightTime: Number(avgFlightTime.toFixed(2)),
      oilChangeRemaining: Number(oilChangeRemaining.toFixed(1)),
      hundredHourRemaining: Number(hundredHourRemaining.toFixed(1)),
      lastOilTach: lastOil ? Number(lastOil.tach.toFixed(1)) : null,
      lastOilDate: lastOil ? lastOil.fecha.toISOString() : null,
      lastHundredTach: lastHundred ? Number(lastHundred.tach.toFixed(1)) : null,
      lastHundredDate: lastHundred ? lastHundred.fecha.toISOString() : null,
      nextOilTach: currentTach != null ? Number((currentTach + oilChangeRemaining).toFixed(1)) : null,
      nextHundredTach: currentTach != null ? Number((currentTach + hundredHourRemaining).toFixed(1)) : null,
      fuelRateLph: fuelRateLph,
      fuelRateGph: fuelRateGph,
      usageStats: {
        rate30d: Number(rate30d.toFixed(3)),
        rate60d: Number(rate60d.toFixed(3)),
        rate90d: Number(rate90d.toFixed(3)),
        weightedRate: Number(weightedRate.toFixed(3)),
        trend: Number(trend.toFixed(1)),
        stdDev: Number(stdDev.toFixed(3)),
      },
      hobbsTachRatio: Number(hobbsTachRatio.toFixed(2)),
      // Activity stats for pilot
      activityStats: {
        flightsPerMonth: Number(flightsPerMonth.toFixed(1)),
        avgDaysBetweenFlights: avgDaysBetweenFlights,
        daysSinceLastFlight: daysSinceLastFlight,
        lastFlightDate: lastFlight ? lastFlight.fecha.toISOString() : null,
        flightsThisMonth: thisMonthFlights.length,
        flightsThisYear: pilotFlightsThisYear,
        activityTrend: Number(activityTrend.toFixed(0)),
        hours3Months: Number(hours3Months.toFixed(1)),
        hours6Months: Number(hours6Months.toFixed(1)),
        flights3Months: flights3Months.length,
        flights6Months: flights6Months.length,
      },
    }
  };

  return <PilotDashboardClient data={data} viewingAsAdmin={isAdmin} />;
}
