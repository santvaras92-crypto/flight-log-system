"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { parseCounter } from "../../lib/counter-input";

type Counters = { hobbs: number | null; tach: number | null };

const format = (n: number) => n.toLocaleString("es-CL", { minimumFractionDigits: 1, maximumFractionDigits: 1, useGrouping: false });

/**
 * Últimos Tach y Hobbs con un cuadro al lado para los finales. No guarda nada:
 * abre /register con los dos valores puestos, y ahí se revisa y se envía.
 */
export default function QuickFlight() {
  const router = useRouter();
  const [last, setLast] = useState<Counters | null>(null);
  const [tach, setTach] = useState("");
  const [hobbs, setHobbs] = useState("");
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/last-flight", { cache: "no-store" });
      if (res.ok) setLast((await res.json()).lastCounters);
    } catch {
      // Sin conexión: quedan los últimos valores conocidos.
    }
  }, []);

  useEffect(() => {
    load();
    // Otro piloto pudo registrar un vuelo mientras la app estaba en segundo plano.
    const onVisible = () => document.visibilityState === "visible" && load();
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [load]);

  if (!last || last.tach === null || last.hobbs === null) return null;
  const { tach: lastTach, hobbs: lastHobbs } = last;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const tachFin = parseCounter(tach);
    const hobbsFin = parseCounter(hobbs);
    if (tachFin === null || tachFin <= lastTach) {
      setError(`El Tach final debe ser mayor a ${format(lastTach)}.`);
      return;
    }
    if (hobbsFin === null || hobbsFin < lastHobbs) {
      setError(`El Hobbs final no puede ser menor a ${format(lastHobbs)}. Si no avanzó, escribe el mismo valor.`);
      return;
    }
    router.push(`/register?tach=${tachFin}&hobbs=${hobbsFin}`);
  };

  const row = (id: string, label: string, previous: number, value: string, onChange: (v: string) => void) => {
    const parsed = parseCounter(value);
    const delta = parsed === null ? null : Number((parsed - previous).toFixed(1));
    return (
      <div className="flex items-center gap-3">
        <label htmlFor={id} className="flex-1 min-w-0">
          <span className="block text-xs text-slate-500 dark:text-muted-foreground">Último {label}</span>
          <span className="block text-xl font-bold text-slate-900 dark:text-foreground">{format(previous)}</span>
        </label>
        <div className="w-40 sm:w-44">
          <input
            id={id}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            aria-label={`${label} final`}
            placeholder={`${label} final`}
            value={value}
            onChange={(e) => { onChange(e.target.value); setError(null); }}
            className="w-full rounded-xl border border-slate-300 dark:border-edge-strong px-3 py-3 bg-slate-50 dark:bg-muted font-mono font-bold text-lg placeholder:font-sans placeholder:font-normal placeholder:text-base"
          />
        </div>
        <span className="w-14 text-right text-sm font-semibold text-blue-600 dark:text-blue-400">
          {delta !== null && delta > 0 ? `+${format(delta)} h` : ""}
        </span>
      </div>
    );
  };

  return (
    <section className="bg-white dark:bg-card rounded-xl shadow-lg px-4 sm:px-6 py-4" aria-labelledby="quick-flight-title">
      <h2 id="quick-flight-title" className="text-lg font-semibold text-slate-800 dark:text-foreground">Anotar vuelo</h2>
      <form onSubmit={submit} noValidate className="mt-3 flex flex-col lg:flex-row lg:items-center gap-3 lg:gap-8">
        {row("quick-tach", "Tach", lastTach, tach, setTach)}
        {row("quick-hobbs", "Hobbs", lastHobbs, hobbs, setHobbs)}
        <button type="submit" className="rounded-xl px-6 py-3 bg-blue-600 hover:bg-blue-700 text-white font-bold transition-colors lg:ml-auto">
          Continuar
        </button>
      </form>
      {error && <p role="alert" className="mt-3 text-sm font-medium text-red-700 dark:text-red-300">{error}</p>}
    </section>
  );
}
