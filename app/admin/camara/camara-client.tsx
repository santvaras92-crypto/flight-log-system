"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import HangarCam from "../../components/HangarCam";

type Info = {
  connected: boolean;
  cameraName: string | null;
  takenAt: string | null;
  error: string | null;
  needsLogin: boolean;
};
type Delivery = { method: string | null; phoneEnding: string | null };
type Step = "login" | "code" | "camera" | "done";

const input =
  "w-full border border-slate-300 dark:border-edge-strong dark:bg-muted rounded-lg px-3 py-2 text-base focus:outline-none focus:ring-2 focus:ring-blue-500";
const button =
  "px-4 py-2 rounded-lg text-sm font-semibold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50";
const buttonLight =
  "px-4 py-2 rounded-lg text-sm font-semibold border border-slate-300 dark:border-edge-strong text-slate-700 dark:text-foreground-soft hover:bg-slate-50 dark:hover:bg-muted disabled:opacity-50";

const describeDelivery = ({ method, phoneEnding }: Delivery) => {
  if (method === "push") return "Blink envió un aviso a la app Blink. Pide el código por WhatsApp para seguir aquí.";
  if (method === "email") return "Blink envió el código al correo de la cuenta.";
  if (method === "totp") return "Usa el código de tu app de autenticación.";
  const how = { whatsapp: "por WhatsApp", voice: "por llamada", sms: "por SMS" }[method ?? ""] ?? "";
  return `Blink envió el código ${how} ${phoneEnding ? `al número terminado en ${phoneEnding}` : "al teléfono de la cuenta"}.`.replace("  ", " ");
};

export default function CamaraClient() {
  const [info, setInfo] = useState<Info | null>(null);
  const [step, setStep] = useState<Step>("login");
  const [cameras, setCameras] = useState<{ id: number; name: string }[]>([]);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [delivery, setDelivery] = useState<Delivery | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  const load = useCallback(async () => {
    const res = await fetch("/api/admin/hangar-cam", { cache: "no-store" });
    if (res.ok) setInfo(await res.json());
    else setError("No se pudo leer el estado de la cámara");
    setRefreshKey((k) => k + 1);
  }, []);

  useEffect(() => {
    load().catch(() => setError("No se pudo leer el estado de la cámara"));
  }, [load]);

  const send = async (body: Record<string, unknown>, label: string) => {
    setBusy(label);
    setError(null);
    try {
      const res = await fetch("/api/admin/hangar-cam", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      return data;
    } catch (e) {
      setError((e instanceof Error && e.message) || "No se pudo conectar");
      return null;
    } finally {
      setBusy(null);
    }
  };

  const capture = async () => {
    await send({ action: "capture" }, "Sacando la foto, puede tardar un minuto…");
    await load();
  };

  const advance = async (body: Record<string, unknown>, label: string) => {
    const data = await send(body, label);
    if (!data) return;
    setPassword("");
    setCode("");
    setCameras(data.cameras ?? []);
    setDelivery(data.delivery ?? null);
    setStep(data.step);
    if (data.step === "done") await capture();
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (step === "code") advance({ action: "code", code }, "Verificando…");
    else advance({ action: "login", email, password }, "Conectando…");
  };

  const disconnect = async () => {
    if (await send({ action: "disconnect" }, "Desconectando…")) {
      setStep("login");
      await load();
    }
  };

  return (
    <main className="max-w-3xl mx-auto px-4 py-6 space-y-6">
      <h1 className="text-2xl font-bold text-slate-800 dark:text-foreground">Cámara del hangar</h1>

      <HangarCam refreshKey={refreshKey} />

      <section className="bg-white dark:bg-card rounded-xl shadow-lg p-4 sm:p-6 space-y-4 text-slate-700 dark:text-foreground-soft">
        {!info && !error && <p>Cargando…</p>}

        {info?.connected && (
          <>
            <p>
              Conectada a la cámara <strong>{info.cameraName}</strong>.
              {!info.takenAt && " Todavía no hay fotos."}
            </p>
            {info.error && <p className="text-amber-700 dark:text-amber-300">Último intento: {info.error}.</p>}
            <div className="flex flex-wrap gap-3">
              <button className={button} disabled={!!busy} onClick={capture}>
                Sacar foto ahora
              </button>
              <button className={buttonLight} disabled={!!busy} onClick={disconnect}>
                Desconectar y borrar la foto
              </button>
            </div>
          </>
        )}

        {info && !info.connected && (
          <form onSubmit={submit} className="space-y-4">
            {info.needsLogin && (
              <p className="text-amber-700 dark:text-amber-300">Blink cerró la sesión. Conéctala de nuevo.</p>
            )}
            {step === "login" && (
              <>
                <p>Entra con la cuenta de Blink del hangar. La clave se usa una sola vez y no se guarda.</p>
                <label className="block space-y-1">
                  <span className="text-sm font-medium">Correo de Blink</span>
                  <input className={input} type="email" autoComplete="off" required value={email} onChange={(e) => setEmail(e.target.value)} />
                </label>
                <label className="block space-y-1">
                  <span className="text-sm font-medium">Clave de Blink</span>
                  <input className={input} type="password" autoComplete="off" required value={password} onChange={(e) => setPassword(e.target.value)} />
                </label>
                <button className={button} disabled={!!busy}>Conectar</button>
              </>
            )}
            {step === "code" && (
              <>
                {delivery && <p>{describeDelivery(delivery)}</p>}
                <label className="block space-y-1">
                  <span className="text-sm font-medium">Código de verificación que envió Blink</span>
                  <input className={input} inputMode="numeric" autoComplete="one-time-code" required value={code} onChange={(e) => setCode(e.target.value)} />
                </label>
                <div className="flex flex-wrap gap-3">
                  <button className={button} disabled={!!busy}>Verificar</button>
                  <button type="button" className={buttonLight} disabled={!!busy} onClick={() => advance({ action: "resend", whatsapp: true }, "Pidiendo el código por WhatsApp…")}>
                    Enviar código por WhatsApp
                  </button>
                  <button type="button" className={buttonLight} disabled={!!busy} onClick={() => setStep("login")}>Empezar de nuevo</button>
                </div>
              </>
            )}
            {step === "camera" && (
              <>
                <p>La cuenta tiene varias cámaras. Elige la que verán los pilotos:</p>
                <div className="flex flex-wrap gap-3">
                  {cameras.map((c) => (
                    <button key={c.id} type="button" className={buttonLight} disabled={!!busy} onClick={() => advance({ action: "camera", cameraId: c.id }, "Guardando…")}>
                      {c.name}
                    </button>
                  ))}
                </div>
              </>
            )}
          </form>
        )}

        <p role="status" className="text-sm empty:hidden">{busy}</p>
        {error && <p role="alert" className="text-sm font-medium text-red-700 dark:text-red-400">{error}</p>}
      </section>
    </main>
  );
}
