/** Lectura de Hobbs o Tach escrita a mano: acepta coma o punto decimal, con un decimal como máximo. */
export function parseCounter(value: string | undefined): number | null {
  const text = (value ?? "").trim().replace(",", ".");
  return /^\d+(\.\d)?$/.test(text) ? Number(text) : null;
}
