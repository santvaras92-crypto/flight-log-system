import { prisma } from '@/lib/prisma';
import { detalleEsRevision100 } from '@/lib/auto-filter-events';

/**
 * Auto-cumplimiento de directivas (AD/DA/SB) ligado a la revisión de 100 horas.
 *
 * Regla de negocio: la revisión de 100 horas equivale a la inspección anual.
 * Cuando se ingresa un vuelo cuyo `detalle` es "REVISION 100 HRS/HORAS", se
 * registra el cumplimiento de las directivas recurrentes aplicables cuyo ciclo
 * esa revisión cubre:
 *   - "Cada 100 Horas 12 Meses"  (horas=100, meses=12)
 *   - "Cada 100 Horas"           (horas=100, sin meses)
 *   - "Cada 12 Meses"            (sin horas, meses=12)
 * Hace lo mismo que `registrarCumplimiento` a mano: avanza cumplimientoFecha /
 * cumplimientoHoras (reinicia el conteo) y deja una fila en ComplianceEvent.
 *
 * Horas: la revisión se hace antes de volar, así que se registra la lectura del
 * dominio al INICIO del vuelo = horas del dominio (al final del vuelo) − Δtach.
 * Los tres dominios (célula, motor, hélice) avanzan con el tach.
 *
 * Seguridad:
 *  - Nunca retrocede: si la directiva ya tiene un cumplimiento del mismo día o
 *    posterior (p. ej. registrado a mano, o se edita un vuelo antiguo), no hace nada.
 *  - Idempotente por lo anterior: reprocesar el mismo vuelo no duplica eventos.
 *  - No lanza: un fallo aquí jamás debe romper aprobar/editar el vuelo.
 */

const AUTO_TAG = 'AUTO: revisión 100 hrs (equivale a anual)';

type Dominio = 'AIRFRAME' | 'ENGINE' | 'PROPELLER';

/** ¿Este ciclo lo cubre una revisión de 100 h / anual? */
export function esDirectivaDeRevision100(d: {
  intervaloHoras: unknown;
  intervaloMeses: number | null;
}): boolean {
  const h = d.intervaloHoras != null ? Number(d.intervaloHoras) : null;
  const m = d.intervaloMeses;
  if (h === 100) return m == null || m === 12;
  if (h == null) return m === 12;
  return false;
}

const day = (d: Date) => d.toISOString().slice(0, 10);

export interface DirectiveComplianceResult {
  updated: string[]; // directivas actualizadas (o que se actualizarían en dryRun)
  skipped: string[]; // directivas omitidas, con el motivo
}

export async function autoRegisterDirectiveCompliance(
  flightId: number,
  opts: { dryRun?: boolean } = {}
): Promise<DirectiveComplianceResult> {
  const result: DirectiveComplianceResult = { updated: [], skipped: [] };
  try {
    const flight = await prisma.flight.findUnique({
      where: { id: flightId },
      select: {
        id: true,
        fecha: true,
        aircraftId: true,
        detalle: true,
        tach_inicio: true,
        tach_fin: true,
        diff_tach: true,
        airframe_hours: true,
        engine_hours: true,
        propeller_hours: true,
      },
    });
    if (!flight || !detalleEsRevision100(flight.detalle)) return result;

    // Δtach del vuelo de revisión (para pasar de "horas al final" a "horas al inicio").
    const delta =
      flight.diff_tach != null
        ? Number(flight.diff_tach)
        : flight.tach_fin != null && flight.tach_inicio != null
          ? Number(flight.tach_fin) - Number(flight.tach_inicio)
          : 0;
    const startHours = (end: unknown): number | null =>
      end != null && !isNaN(Number(end)) ? Number((Number(end) - delta).toFixed(1)) : null;
    const horasPorDominio: Record<Dominio, number | null> = {
      AIRFRAME: startHours(flight.airframe_hours),
      ENGINE: startHours(flight.engine_hours),
      PROPELLER: startHours(flight.propeller_hours),
    };

    const directives = await prisma.complianceDirective.findMany({
      where: { aircraftId: flight.aircraftId, aplicabilidad: 'APLICA', recurrente: true },
    });

    for (const d of directives) {
      const label = `${d.tipo} ${d.numero}`;
      if (!esDirectivaDeRevision100(d)) continue;

      // Nunca retroceder ni duplicar.
      if (d.cumplimientoFecha && day(d.cumplimientoFecha) >= day(flight.fecha)) {
        result.skipped.push(`${label}: ya tiene cumplimiento del ${day(d.cumplimientoFecha)}`);
        continue;
      }

      const horas = horasPorDominio[d.dominio as Dominio] ?? null;
      // Un ciclo por horas sin lectura del dominio dejaría el cálculo sin base.
      if (d.intervaloHoras != null && horas == null) {
        result.skipped.push(`${label}: el vuelo no trae horas de ${d.dominio}`);
        continue;
      }

      if (!opts.dryRun) {
        await prisma.$transaction([
          prisma.complianceDirective.update({
            where: { id: d.id },
            data: { cumplimientoFecha: flight.fecha, cumplimientoHoras: horas },
          }),
          prisma.complianceEvent.create({
            data: {
              directiveId: d.id,
              fecha: flight.fecha,
              horas,
              notas: `${AUTO_TAG} (vuelo #${flight.id})`,
            },
          }),
        ]);
      }
      result.updated.push(
        `${label} [${d.periodicidadRaw ?? '-'}] → ${day(flight.fecha)}${horas != null ? ` @ ${horas} h ${d.dominio}` : ''}`
      );
    }
  } catch (err) {
    console.error('[auto-directive-compliance] Error registrando cumplimientos:', err);
  }
  return result;
}
