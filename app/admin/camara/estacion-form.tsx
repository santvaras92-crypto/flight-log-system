"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { button, buttonLight, input } from "./styles";

type Info = { stationName: string | null; observedAt: string | null; error: string | null };
type Station = { mac: string; name: string };

/** Conexión de la estación meteorológica Ecowitt (solo admin). */
export default function EstacionForm({ onChange }: { onChange: () => void }) {
  const [info, setInfo] = useState<Info | null>(null);
  const [applicationKey, setApplicationKey] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [stations, setStations] = useState<Station[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await fetch("/api/admin/hangar-weather", { cache: "no-store" });
    if (res.ok) setInfo(await res.json());
    else setError("No se pudo leer el estado de la estación");
  }, []);

  useEffect(() => {
    load().catch(() => setError("No se pudo leer el estado de la estación"));
  }, [load]);

  const send = async (body: Record<string, unknown>) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/hangar-weather", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setStations(data.stations ?? []);
      if (data.ok) {
        setApplicationKey("");
        setApiKey("");
        await load();
        onChange();
      }
    } catch (e) {
      setError((e instanceof Error && e.message) || "No se pudo conectar");
    } finally {
      setBusy(false);
    }
  };

  const connect = (mac?: string) => send({ action: "connect", applicationKey, apiKey, mac });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    connect();
  };

  return (
    <section className="bg-white dark:bg-card rounded-xl shadow-lg p-4 sm:p-6 space-y-4 text-slate-700 dark:text-foreground-soft">
      <h2 className="text-lg font-semibold text-slate-800 dark:text-foreground">Estación meteorológica Ecowitt</h2>
      {info?.stationName && (
        <>
          <p>
            Conectada a <strong>{info.stationName}</strong>. El viento, el QNH, la temperatura y la lluvia aparecen junto a la foto.
          </p>
          {info.error && <p className="text-amber-700 dark:text-amber-300">Última consulta: {info.error}.</p>}
          <button className={buttonLight} disabled={busy} onClick={() => send({ action: "disconnect" })}>
            Desconectar estación
          </button>
        </>
      )}
      {info && !info.stationName && (
        <form onSubmit={submit} className="space-y-4">
          <p>
            Crea las dos llaves en{" "}
            <a className="text-blue-600 dark:text-blue-400 underline" href="https://www.ecowitt.net/home/user" target="_blank" rel="noopener noreferrer">
              ecowitt.net, Private Center
            </a>{" "}
            y pégalas aquí. Quedan guardadas cifradas.
          </p>
          <label className="block space-y-1">
            <span className="text-sm font-medium">Application Key</span>
            <input className={input} type="password" autoComplete="off" required value={applicationKey} onChange={(e) => setApplicationKey(e.target.value)} />
          </label>
          <label className="block space-y-1">
            <span className="text-sm font-medium">API Key</span>
            <input className={input} type="password" autoComplete="off" required value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
          </label>
          {stations.length === 0 ? (
            <button className={button} disabled={busy}>Conectar estación</button>
          ) : (
            <div className="space-y-2">
              <p>La cuenta tiene varias estaciones. Elige la de Curacaví:</p>
              <div className="flex flex-wrap gap-3">
                {stations.map((s) => (
                  <button key={s.mac} type="button" className={buttonLight} disabled={busy} onClick={() => connect(s.mac)}>
                    {s.name}
                  </button>
                ))}
              </div>
            </div>
          )}
        </form>
      )}
      {error && <p role="alert" className="text-sm font-medium text-red-700 dark:text-red-400">{error}</p>}
    </section>
  );
}
