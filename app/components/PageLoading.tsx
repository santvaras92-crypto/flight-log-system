// Shown right away while a page renders on the server (Next.js loading.tsx),
// so navigating between dashboard, registro and validación feels instant.
export default function PageLoading({ label }: { label: string }) {
  return (
    <div className="min-h-[60vh] flex flex-col items-center justify-center gap-3 pt-24">
      <div className="h-8 w-8 rounded-full border-4 border-blue-200 border-t-blue-700 animate-spin" />
      <p className="text-sm text-slate-500 dark:text-muted-foreground">Cargando {label}…</p>
    </div>
  );
}
