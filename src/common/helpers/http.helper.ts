/**
 * Ejecuta `globalThis.fetch` con cancelación automática por timeout vía AbortController.
 * Mantiene la llamada directa a `fetch(...)` para compatibilidad total con spies de Jest.
 */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 15_000,
): Promise<{ response: Response; latencyMs: number }> {
  const startTime = Date.now();
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      ...init,
      signal: controller.signal,
    });
    return {
      response,
      latencyMs: Date.now() - startTime,
    };
  } finally {
    clearTimeout(timeoutId);
  }
}
