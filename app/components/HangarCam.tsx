"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { DAY_START, PHOTO_STALE_MIN } from "../../lib/hangar-cam-schedule";
import { Icon } from "./Icon";
import type { HangarWeather } from "../../lib/hangar-weather";
import ImagePreviewModal from "./ImagePreviewModal";
import RunwayWind from "./RunwayWind";

type Info = { connected: boolean; takenAt: string | null; daylight: boolean; weather: HangarWeather | null };

const formatTaken = (iso: string) =>
  new Date(iso).toLocaleString("es-CL", {
    timeZone: "America/Santiago",
    weekday: "short",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });

const formatAge = (min: number) => {
  if (min < 1) return "recién";
  if (min < 60) return `hace ${min} min`;
  const h = Math.floor(min / 60);
  if (h >= 48) return `hace ${Math.floor(h / 24)} días`;
  const rest = min % 60;
  return rest === 0 ? `hace ${h} h` : `hace ${h} h ${rest} min`;
};

// Una lectura de viento de más de 15 minutos ya no describe el viento actual.
const WEATHER_STALE_MIN = 15;

const formatWind = ({ windKt, gustKt, windDir }: HangarWeather) => {
  const speed = Math.round(windKt);
  const gust = gustKt === null ? 0 : Math.round(gustKt);
  const gusts = gust > speed ? `, ráfagas ${gust} kt` : "";
  if (speed < 1) return `Calma${gusts}`;
  const dir = windDir === null ? "" : `${String(Math.round(windDir / 10) * 10 || 360).padStart(3, "0")}° / `;
  return `${dir}${speed} kt${gusts}`;
};

const formatNumber = (n: number, digits = 0) =>
  n.toLocaleString("es-CL", { minimumFractionDigits: digits, maximumFractionDigits: digits });

function Weather({ weather, now }: { weather: HangarWeather; now: number }) {
  const ageMin = Math.max(0, Math.floor((now - Date.parse(weather.observedAt)) / 60_000));
  const stale = ageMin > WEATHER_STALE_MIN;
  const { tempC, dewPointC, qnhHpa, rainRateMm, rainDayMm } = weather;
  const items: [string, string][] = [["Viento", formatWind(weather)]];
  if (qnhHpa !== null) {
    // hPa sin decimales hacia abajo, como en los informes aeronáuticos; inHg para el altímetro del avión.
    items.push(["QNH", `${Math.floor(qnhHpa)} hPa / ${(qnhHpa * 0.02953).toFixed(2)} inHg`]);
  }
  if (tempC !== null) {
    items.push(
      dewPointC === null
        ? ["Temperatura", `${formatNumber(tempC)} °C`]
        : ["Temp. / rocío", `${formatNumber(tempC)} / ${formatNumber(dewPointC)} °C`],
    );
  }
  if (rainDayMm !== null) {
    items.push(["Lluvia hoy", `${formatNumber(rainDayMm, 1)} mm${rainRateMm ? " (lloviendo)" : ""}`]);
  }
  return (
    <div className="px-4 sm:px-6 py-3 border-t border-slate-200 dark:border-edge">
      <dl className={`flex flex-wrap gap-x-8 gap-y-2 ${stale ? "opacity-60" : ""}`}>
        {items.map(([label, value]) => (
          <div key={label}>
            <dt className="text-xs text-slate-500 dark:text-muted-foreground">{label}</dt>
            <dd className="font-semibold text-slate-800 dark:text-foreground">{value}</dd>
          </div>
        ))}
      </dl>
      {!stale && <RunwayWind windKt={weather.windKt} windDir={weather.windDir} />}
      <p className={`mt-2 text-xs ${stale ? "font-medium text-amber-800 dark:text-amber-300" : "text-slate-500 dark:text-muted-foreground"}`}>
        {stale ? "Datos antiguos de la estación" : "Estación meteorológica de Curacaví"} · {formatAge(ageMin)}
      </p>
    </div>
  );
}

/**
 * Última foto del cielo de Curacaví. Sin foto no ocupa espacio, salvo para el
 * admin (`showSettings`), que ve el acceso para conectar la cámara.
 */
export default function HangarCam({ refreshKey = 0, showSettings = false }: { refreshKey?: number; showSettings?: boolean }) {
  const [info, setInfo] = useState<Info | null>(null);
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const closePreview = useCallback(() => setOpen(false), []);

  const load = useCallback(async () => {
    setNow(Date.now());
    try {
      const res = await fetch("/api/hangar-cam", { cache: "no-store" });
      if (res.ok) setInfo(await res.json());
    } catch {
      // Sin conexión: queda la foto anterior y su antigüedad sigue avanzando.
    }
  }, []);

  useEffect(() => {
    load();
    const timer = setInterval(load, 60_000);
    // El teléfono congela los timers en segundo plano: actualizar al volver.
    const onVisible = () => document.visibilityState === "visible" && load();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load, refreshKey]);

  const settings = showSettings && (
    <Link href="/admin/camara" className="text-sm font-medium text-blue-600 dark:text-blue-400 hover:underline">
      {info?.connected ? "Configurar cámara" : "Conectar cámara"}
    </Link>
  );

  if (!info?.takenAt) {
    if (!info || !settings) return null;
    return (
      <section className="bg-white dark:bg-card rounded-xl shadow-lg px-4 sm:px-6 py-3 flex items-center justify-between gap-4">
        <h2 className="font-semibold text-slate-800 dark:text-foreground">Cielo en Curacaví</h2>
        {settings}
      </section>
    );
  }

  const ageMin = Math.max(0, Math.floor((now - Date.parse(info.takenAt)) / 60_000));
  const imageUrl = `/api/hangar-cam/image?t=${encodeURIComponent(info.takenAt)}`;
  const stale = ageMin > PHOTO_STALE_MIN;

  return (
    <section className="bg-white dark:bg-card rounded-xl shadow-lg overflow-hidden" aria-label="Cielo en Curacaví">
      <div className="px-4 sm:px-6 py-3 flex items-center justify-between flex-wrap gap-x-4 gap-y-1 border-b border-slate-200 dark:border-edge">
        <h2 className="text-lg font-semibold text-slate-800 dark:text-foreground">Cielo en Curacaví</h2>
        <p className="text-sm text-slate-600 dark:text-foreground-soft">
          {formatTaken(info.takenAt)} · {formatAge(ageMin)}
        </p>
      </div>
      {stale && (
        <p className="px-4 sm:px-6 py-2 flex items-center gap-2 text-sm font-medium bg-amber-50 dark:bg-amber-500/10 text-amber-800 dark:text-amber-300">
          <Icon name="warning" className="w-4 h-4 shrink-0" />
          {info.daylight
            ? "Foto antigua: no muestra el cielo de ahora."
            : `Foto antigua. De noche no se actualiza; vuelve a las ${DAY_START}.`}
        </p>
      )}
      <button type="button" onClick={() => setOpen(true)} className="block w-full bg-slate-900" aria-label="Ver la foto en grande">
        {/* eslint-disable-next-line @next/next/no-img-element -- foto privada, no pasa por el optimizador */}
        <img
          src={imageUrl}
          alt="Vista exterior desde el hangar de Curacaví"
          className={`w-full h-48 sm:h-72 object-cover ${stale ? "opacity-60" : ""}`}
        />
      </button>
      {info.weather && <Weather weather={info.weather} now={now} />}
      <div className="px-4 sm:px-6 py-2 flex items-center justify-between flex-wrap gap-x-4 gap-y-1">
        <p className="text-xs text-slate-500 dark:text-muted-foreground">
          La foto se actualiza cada 30 minutos de día. Es solo una referencia: revisa el pronóstico antes de volar.
        </p>
        {settings}
      </div>
      <ImagePreviewModal imageUrl={open ? imageUrl : null} onClose={closePreview} alt="Vista exterior desde el hangar de Curacaví" />
    </section>
  );
}
