/**
 * Pista 11/29 de Curacaví (SCCV) con el viento descompuesto, dibujada como se ve
 * en la foto de la cámara (mira al suroeste): la 29 a la izquierda, la 11 a la
 * derecha y el sur arriba.
 *
 * Dimensiones y superficie: AIP Chile, VAC SCCV (AMDT 63). El AIP no publica el
 * rumbo exacto: 109°/289° verdadero está medido sobre el plano de esa misma carta.
 */
const RWY_29_TRUE = 289;

/** Componentes del viento en el dibujo: `along` > 0 sopla hacia la derecha, `across` > 0 hacia abajo. */
export function runwayWind(windKt: number, windDir: number) {
  const angle = ((windDir + 180 - RWY_29_TRUE) * Math.PI) / 180;
  const along = Math.round(windKt * Math.cos(angle)) || 0;
  const across = Math.round(windKt * Math.sin(angle)) || 0;
  // El viento hacia la derecha (este a oeste) es de frente para la 11.
  const headwind = along > 0 ? "11" : along < 0 ? "29" : null;
  return { along, across, headwind };
}

function Component({ kt, rotation }: { kt: number; rotation: number }) {
  return (
    <span className="flex items-center gap-1.5 font-semibold text-slate-800 dark:text-foreground">
      <svg viewBox="0 0 24 24" className="w-6 h-6" fill="none" stroke="currentColor" strokeWidth={1.5} style={{ transform: `rotate(${rotation}deg)` }}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M3 12h18m-7-7 7 7-7 7" />
      </svg>
      <span>
        {kt}
        <sup className="ml-0.5 text-xs font-medium">kt</sup>
      </span>
    </span>
  );
}

export default function RunwayWind({ windKt, windDir }: { windKt: number; windDir: number | null }) {
  if (windDir === null) return null;
  const { along, across, headwind } = runwayWind(windKt, windDir);
  const number = (rwy: "11" | "29") => (
    <span
      className={`text-2xl font-semibold ${
        headwind === null
          ? "text-slate-500 dark:text-muted-foreground"
          : headwind === rwy
            ? "text-green-700 dark:text-green-400"
            : "text-red-700 dark:text-red-400"
      }`}
    >
      {rwy}
    </span>
  );
  const label = [
    "Pista 11/29, asfalto, 800 por 18 metros",
    headwind ? `viento de frente para la ${headwind}: ${Math.abs(along)} nudos` : "sin viento de frente",
    `viento cruzado ${across === 0 ? "nulo" : `desde el ${across > 0 ? "sur" : "norte"}: ${Math.abs(across)} nudos`}`,
  ].join(", ");

  return (
    <div role="img" aria-label={label} className="mt-3 max-w-md">
      <div className="flex justify-center gap-10 mb-1">
        {along !== 0 && <Component kt={Math.abs(along)} rotation={along > 0 ? 0 : 180} />}
        {across !== 0 && <Component kt={Math.abs(across)} rotation={across > 0 ? 90 : -90} />}
        {along === 0 && across === 0 && <span className="text-sm text-slate-500 dark:text-muted-foreground">Sin viento en la pista</span>}
      </div>
      <div className="flex items-center gap-2">
        {number("29")}
        <div className="flex-1 h-9 flex items-center justify-center gap-3 bg-slate-500 dark:bg-slate-600 text-white text-sm font-semibold">
          800 x 18 m
          <span className="px-2 py-0.5 rounded bg-slate-800 text-xs">ASPH</span>
        </div>
        {number("11")}
      </div>
    </div>
  );
}
