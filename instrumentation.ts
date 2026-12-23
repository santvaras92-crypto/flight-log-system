/** Se ejecuta una vez al arrancar el servidor (Next.js instrumentation hook). */
export async function register() {
  // Solo en Railway: en local la base es la de producción y no debe escribirse sola.
  if (process.env.NEXT_RUNTIME === 'nodejs' && process.env.RAILWAY_ENVIRONMENT_NAME === 'production') {
    const { startHangarCamScheduler } = await import('./lib/hangar-cam');
    startHangarCamScheduler();
    const { startUFScheduler } = await import('./lib/uf-service');
    startUFScheduler();
  }
}
