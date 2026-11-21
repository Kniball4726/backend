/**
 * Utilidades aritméticas para importes monetarios almacenados en centavos.
 */

export function round2(value: number): number {
  return Number(value.toFixed(2));
}

export function centsToPesos(cents: number): number {
  return Number((cents / 100).toFixed(2));
}

export function pesosToCents(pesos: number): number {
  return Math.round(pesos * 100);
}
