import { config } from '../config.js';
import { pool, json } from '../db.js';
import { log } from '../log.js';

let lastCall = 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class HttpError extends Error {
  constructor(public status: number, public url: string, body: string) {
    super(`HTTP ${status} ${url} :: ${body.slice(0, 200)}`);
  }
}

/**
 * GET a la API de Sefaria con:
 *  - pausa mínima entre llamadas (SEFARIA_MIN_INTERVAL_MS)
 *  - reintentos con backoff ante 429 / 5xx / errores de red
 *  - registro de la respuesta completa en torah.api_response
 */
export async function sefariaGet<T = any>(
  path: string,
  params: Record<string, string | number | (string | number)[] | undefined> = {},
  endpoint = path.split('/').slice(2, 4).join('/'),
): Promise<T> {
  const url = new URL(path, config.sefaria.baseUrl);
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined) continue;
    for (const item of Array.isArray(v) ? v : [v]) url.searchParams.append(k, String(item));
  }
  const headers: Record<string, string> = { accept: 'application/json' };
  if (config.sefaria.apiKey) headers['x-api-key'] = config.sefaria.apiKey;

  const maxAttempts = 5;
  for (let attempt = 1; ; attempt++) {
    const wait = lastCall + config.sefaria.minIntervalMs - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();

    let status = 0;
    let text = '';
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(60_000) });
      status = res.status;
      text = await res.text();
    } catch (e) {
      if (attempt >= maxAttempts) throw e;
      log.warn(`red: ${(e as Error).message} — reintento ${attempt}/${maxAttempts - 1}`);
      await sleep(1000 * 2 ** attempt);
      continue;
    }

    if ((status === 429 || status >= 500) && attempt < maxAttempts) {
      log.warn(`HTTP ${status} en ${url.pathname} — reintento ${attempt}/${maxAttempts - 1}`);
      await sleep(1000 * 2 ** attempt);
      continue;
    }

    let body: any = null;
    try {
      body = JSON.parse(text);
    } catch {
      /* no es JSON */
    }
    await pool.query(
      `INSERT INTO torah.api_response (source, endpoint, url, http_status, body) VALUES ('sefaria',$1,$2,$3,$4)`,
      [endpoint, url.toString(), status, json(body ?? { raw: text.slice(0, 2000) })],
    );
    if (status !== 200 || body === null) throw new HttpError(status, url.toString(), text);
    if (body && typeof body === 'object' && !Array.isArray(body) && 'error' in body) {
      throw new HttpError(status, url.toString(), String(body.error));
    }
    return body as T;
  }
}

/** Codifica un ref para usarlo dentro del path (respeta espacios y apóstrofes). */
export const refPath = (ref: string) => encodeURIComponent(ref);
