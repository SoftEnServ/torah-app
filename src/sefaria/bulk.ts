/**
 * Carga por sección desde la exportación oficial de Sefaria (Sefaria-Export).
 *
 * Sefaria pide no descargar la biblioteca a través de la API: para cargas masivas publica un archivo JSON
 * por libro y versión en un bucket público, con un índice (books.json) que se regenera cada mes.
 *
 *   1. Se lee books.json y se filtran los libros de la sección (p.ej. 'Talmud/Bavli'), sin comentarios.
 *   2. Por cada libro e idioma (hebreo/arameo e inglés) se elige UNA versión (ver chooseVersion).
 *   3. Se descarga el archivo completo y se guarda en una transacción por libro.
 *   4. torah.sefaria_import registra cada libro: done / failed / missing. Volver a ejecutar el comando
 *      salta lo ya cargado y reintenta solo lo que falló.
 */
import type pg from 'pg';
import { config } from '../config.js';
import { pool, tx, json } from '../db.js';
import { log } from '../log.js';
import { recordFailure } from '../failures.js';
import { cleanText } from '../util/html.js';

export type BookEntry = { title: string; language: 'Hebrew' | 'English'; versionTitle: string; categories: string[]; json_url: string };
export type SpecialFile = { path: string; url: string; size: number };
export type BooksIndex = { generated_at: string; base_url: string; books: BookEntry[]; special_files?: SpecialFile[] };
export type ExportFile = {
  title: string;
  heTitle?: string;
  language?: string;
  versionTitle?: string;
  versionSource?: string;
  license?: string;
  actualLanguage?: string;
  sectionNames?: string[];
  categories?: string[];
  versions?: [string, string][];
  text: unknown;
  [k: string]: unknown;
};

const LANG: Record<string, 'Hebrew' | 'English'> = { he: 'Hebrew', en: 'English' };
/** Traducción a otro idioma guardada en la carpeta English/Hebrew, p.ej. 'Sefaria Community Translation [es]'. */
const OTHER_LANG_SUFFIX = /\[([A-Za-z-]{2,4})\]\s*$/;
/**
 * Categorías de comentarios (Rashí, Tosafot, Bartenura…), excluidos salvo --with-commentary.
 * Los comentarios se categorizan como "Rishonim on Talmud", "Acharonim on Mishnah", "Commentary"…
 * En cambio "Rishonim"/"Acharonim" a secas indican la época de una obra propia (Musar, Halajá,
 * Responsa…), y esas sí se cargan.
 */
const COMMENTARY = /\bon\b|Commentary|Guides/;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Descarga un archivo con reintentos. Devuelve el texto y su huella (ETag), que cambia si cambia el contenido. */
export async function fetchFile(url: string, timeoutMs = 300_000): Promise<{ text: string; etag: string | null }> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) return { text: await res.text(), etag: res.headers.get('etag') };
      if (res.status === 404) throw Object.assign(new Error(`HTTP 404 ${url}`), { notFound: true });
      if ((res.status === 429 || res.status >= 500) && attempt < 5) throw new Error(`HTTP ${res.status}`);
      throw Object.assign(new Error(`HTTP ${res.status} ${url}`), { fatal: true });
    } catch (e: any) {
      if (e.notFound || e.fatal || attempt >= 5) throw e;
      log.warn(`descarga: ${e.message} — reintento ${attempt}/4`);
      await sleep(1000 * 2 ** attempt);
    }
  }
}

export async function fetchWithRetry(url: string, timeoutMs = 300_000): Promise<string> {
  return (await fetchFile(url, timeoutMs)).text;
}

/**
 * Huella (ETag) actual de un archivo del bucket, sin descargarlo.
 * Devuelve 'missing' si el archivo ya no existe, o null si no se pudo consultar.
 */
export async function remoteEtag(index: BooksIndex, url: string): Promise<string | 'missing' | null> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(downloadUrl(index, url), { method: 'HEAD', signal: AbortSignal.timeout(30_000) });
      if (res.status === 404) return 'missing';
      if (res.ok) return res.headers.get('etag');
    } catch {
      /* se reintenta */
    }
    await sleep(500 * attempt);
  }
  return null;
}

let cachedIndex: BooksIndex | undefined;
export async function loadIndex(): Promise<BooksIndex> {
  if (cachedIndex) return cachedIndex;
  log.info(`leyendo índice ${config.export.indexUrl}`);
  cachedIndex = JSON.parse(await fetchWithRetry(config.export.indexUrl)) as BooksIndex;
  log.info(`índice del ${cachedIndex.generated_at}: ${cachedIndex.books.length} archivos`);
  return cachedIndex;
}

/** URL real de descarga; SEFARIA_EXPORT_BASE_URL permite usar un espejo o un servidor de prueba. */
export function downloadUrl(index: BooksIndex, url: string) {
  return config.export.baseUrl && url.startsWith(index.base_url) ? config.export.baseUrl + url.slice(index.base_url.length) : url;
}

/**
 * Elige una versión por libro e idioma:
 *   1. la primera de la lista de preferencia (SEFARIA_EXPORT_PREFER) que exista para ese libro;
 *   2. si no, la versión más frecuente en la sección (suele ser la edición sistemática y completa);
 *   3. si hay empate, se decide por tamaño de archivo (HEAD, sin descargar):
 *      - si una versión tiene al menos el 90% del tamaño de 'merged', es una edición completa → esa;
 *      - si todas son parciales (p.ej. Arukh HaShulchan) → 'merged' (todas combinadas), solo si en esa
 *        carpeta todas las versiones son del mismo idioma;
 *      - si no se puede usar 'merged' → la versión más grande.
 * Nunca usa traducciones a otros idiomas guardadas en la carpeta English/Hebrew (sufijo [es], [fr], …),
 * ni 'merged' si esa carpeta las contiene (podría mezclar idiomas).
 */
type Choice = { entry?: BookEntry; reason: string; ties?: BookEntry[]; merged?: BookEntry; error?: string; alternatives?: BookEntry[] };
function chooseVersion(candidates: BookEntry[], frequency: Map<string, number>): Choice {
  const usable = candidates.filter((b) => b.versionTitle !== 'merged' && !OTHER_LANG_SUFFIX.test(b.versionTitle));
  for (const pref of config.export.prefer) {
    const hit = usable.find((b) => b.versionTitle === pref);
    if (hit) return { entry: hit, reason: 'preferida' };
  }
  if (!usable.length) return { reason: 'sin versión' };
  const freq = (b: BookEntry) => frequency.get(b.versionTitle) ?? 0;
  const top = Math.max(...usable.map(freq));
  const ties = usable.filter((b) => freq(b) === top);
  if (ties.length === 1) return { entry: ties[0], reason: top > 1 ? 'la más común' : 'única' };
  const merged = candidates.find((b) => b.versionTitle === 'merged');
  const sameLanguage = candidates.every((b) => b.versionTitle === 'merged' || !OTHER_LANG_SUFFIX.test(b.versionTitle));
  return { entry: ties[0], reason: 'empate', ties, merged: merged && sameLanguage ? merged : undefined };
}

/** Resuelve un empate por tamaño de archivo (ver chooseVersion). */
async function breakTie(index: BooksIndex, c: Choice): Promise<Choice> {
  const sizes = await Promise.all(c.ties!.map((b) => remoteSize(index, b.json_url)));
  const best = sizes.indexOf(Math.max(...sizes));
  const bestEntry = c.ties![best];
  if (!c.merged) return { entry: bestEntry, reason: `empate: la más grande de ${c.ties!.length}` };
  const mergedSize = await remoteSize(index, c.merged.json_url);
  if (!mergedSize || !sizes[best]) {
    // Sin tamaños (p.ej. el bucket no respondió): no se elige al azar; queda como falla y se reintenta.
    return { reason: `empate de ${c.ties!.length} sin poder comparar tamaños`, error: 'no se pudo consultar el tamaño de las versiones para desempatar' };
  }
  if (sizes[best] >= 0.9 * mergedSize) return { entry: bestEntry, reason: `empate: edición completa (${Math.round((100 * sizes[best]) / mergedSize)}% de merged)` };
  return { entry: c.merged, reason: `merged: ${c.ties!.length} versiones parciales (la mayor es ${Math.round((100 * sizes[best]) / mergedSize)}%)` };
}

/**
 * Versiones de respaldo, en orden, por si la elegida viene vacía (Sefaria a veces publica una
 * "Community Translation" sin texto): las demás del mismo idioma por frecuencia y, al final, 'merged'
 * solo si en esa carpeta todas las versiones son del mismo idioma.
 */
function alternativesFor(candidates: BookEntry[], frequency: Map<string, number>, chosen?: BookEntry): BookEntry[] {
  const usable = candidates
    .filter((b) => b !== chosen && b.versionTitle !== 'merged' && !OTHER_LANG_SUFFIX.test(b.versionTitle))
    .sort((a, b) => (frequency.get(b.versionTitle) ?? 0) - (frequency.get(a.versionTitle) ?? 0));
  const merged = candidates.find((b) => b.versionTitle === 'merged');
  const sameLanguage = candidates.every((b) => b.versionTitle === 'merged' || !OTHER_LANG_SUFFIX.test(b.versionTitle));
  return merged && merged !== chosen && sameLanguage ? [...usable, merged] : usable;
}

/** Tamaño de un archivo del bucket sin descargarlo (HEAD). */
async function remoteSize(index: BooksIndex, url: string): Promise<number> {
  try {
    const res = await fetch(downloadUrl(index, url), { method: 'HEAD', signal: AbortSignal.timeout(30_000) });
    return Number(res.headers.get('content-length') ?? 0);
  } catch {
    return 0;
  }
}

export type Plan = {
  title: string; categories: string[]; lang: 'he' | 'en'; entry?: BookEntry; reason: string; error?: string;
  /** Otras versiones del mismo libro e idioma, por si la elegida viene vacía. */
  alternatives: BookEntry[];
};

export async function planSection(
  section: string,
  opts: { withCommentary?: boolean; only?: string[]; match?: string } = {},
): Promise<Plan[]> {
  const index = await loadIndex();
  const prefix = section.split('/').map((s) => s.trim()).filter(Boolean);
  const titleFilter = opts.match ? new RegExp(opts.match) : undefined;
  const inSection = index.books.filter(
    (b) =>
      prefix.every((p, i) => b.categories[i] === p) &&
      (opts.withCommentary || !b.categories.slice(prefix.length).some((c) => COMMENTARY.test(c))) &&
      (!opts.only?.length || opts.only.includes(b.title)) &&
      (!titleFilter || titleFilter.test(b.title)),
  );
  if (!inSection.length) throw new Error(`La sección "${section}" no tiene libros. Usa sefaria:sections para ver los nombres.`);

  const plans: Plan[] = [];
  for (const lang of config.export.languages) {
    const folder = LANG[lang];
    const ofLang = inSection.filter((b) => b.language === folder);
    const frequency = new Map<string, number>();
    for (const b of ofLang) frequency.set(b.versionTitle, (frequency.get(b.versionTitle) ?? 0) + 1);
    const titles = [...new Map(inSection.map((b) => [b.title, b.categories])).entries()];
    for (const [title, categories] of titles) {
      const candidates = ofLang.filter((b) => b.title === title);
      let choice = chooseVersion(candidates, frequency);
      if (choice.ties) choice = await breakTie(index, choice);
      plans.push({ title, categories, lang, entry: choice.entry, reason: choice.reason, error: choice.error,
                   alternatives: alternativesFor(candidates, frequency, choice.entry) });
    }
  }
  return plans;
}

/** Recorre el texto (arreglos anidados o, en textos complejos, objetos por sección) → segmentos. */
export function* walk(text: unknown, node: string[], address: number[]): Generator<[string, number[], string]> {
  if (typeof text === 'string') {
    if (text.trim()) yield [node.join(', '), address, text];
  } else if (Array.isArray(text)) {
    for (let i = 0; i < text.length; i++) yield* walk(text[i], node, [...address, i + 1]);
  } else if (text && typeof text === 'object') {
    for (const [key, value] of Object.entries(text)) yield* walk(value, key ? [...node, key] : node, address);
  }
}

/** Posición → etiqueta de referencia. En el Talmud la primera sección es la cara de la hoja: 3 → 2a, 4 → 2b. */
function refLabel(title: string, node: string, address: number[], sectionNames?: string[]) {
  const parts = address.map(String);
  if (sectionNames?.[0] === 'Daf' && address.length) {
    const i = address[0];
    parts[0] = `${Math.ceil(i / 2)}${i % 2 === 1 ? 'a' : 'b'}`;
  }
  return `${title}${node ? `, ${node}` : ''} ${parts.join(':')}`;
}

export async function loadBook(c: pg.PoolClient, p: Plan, entry: BookEntry, file: ExportFile): Promise<number> {
  await c.query(
    `INSERT INTO torah.sefaria_book (title, he_title, categories, primary_category, section_names, updated_at)
     VALUES ($1,$2,$3,$4,$5, now())
     ON CONFLICT (title) DO UPDATE SET
       he_title = COALESCE(EXCLUDED.he_title, torah.sefaria_book.he_title),
       categories = EXCLUDED.categories,
       primary_category = COALESCE(torah.sefaria_book.primary_category, EXCLUDED.primary_category),
       section_names = COALESCE(EXCLUDED.section_names, torah.sefaria_book.section_names), updated_at = now()`,
    [p.title, file.heTitle ?? null, p.categories, p.categories[0], file.sectionNames ?? null],
  );
  const { text, ...meta } = file;
  const v = await c.query(
    `INSERT INTO torah.sefaria_version
       (book_title, version_title, language, actual_language, direction, is_source, license, version_source, origin, raw, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'export',$9, now())
     ON CONFLICT (book_title, language, version_title) DO UPDATE SET
       actual_language = EXCLUDED.actual_language, license = COALESCE(EXCLUDED.license, torah.sefaria_version.license),
       version_source = EXCLUDED.version_source, origin = 'export', raw = EXCLUDED.raw, updated_at = now()
     RETURNING id`,
    [p.title, entry.versionTitle, p.lang, file.actualLanguage ?? p.lang, p.lang === 'he' ? 'rtl' : 'ltr', p.lang === 'he',
     file.license ?? null, file.versionSource ?? null, json(meta)],
  );
  const versionId: number = v.rows[0].id;
  await c.query(`DELETE FROM torah.sefaria_segment WHERE version_id = $1`, [versionId]);
  // Si antes se cargó otra versión de la exportación para este libro e idioma, se reemplaza
  // (sus segmentos se borran en cascada). Las versiones cargadas por API (la Torá) no se tocan.
  await c.query(
    `DELETE FROM torah.sefaria_version WHERE book_title = $1 AND language = $2 AND origin = 'export' AND id <> $3`,
    [p.title, p.lang, versionId],
  );

  // Inserción por lotes con unnest: miles de segmentos por libro en pocas consultas.
  let batch: { node: string[]; ref: string[]; addr: string[]; content: string[] } = { node: [], ref: [], addr: [], content: [] };
  let total = 0;
  const flush = async () => {
    if (!batch.ref.length) return;
    await c.query(
      `INSERT INTO torah.sefaria_segment (version_id, node, ref, address, content)
       SELECT $1, n, r, a::int[], t FROM unnest($2::text[], $3::text[], $4::text[], $5::text[]) AS u(n, r, a, t)`,
      [versionId, batch.node, batch.ref, batch.addr, batch.content],
    );
    total += batch.ref.length;
    batch = { node: [], ref: [], addr: [], content: [] };
  };
  for (const [node, address, content] of walk(text, [], [])) {
    const addr = address.length ? address : [1];
    batch.node.push(node);
    batch.ref.push(refLabel(p.title, node, addr, file.sectionNames));
    batch.addr.push(`{${addr.join(',')}}`);
    batch.content.push(cleanText(content));
    if (batch.ref.length >= 2000) await flush();
  }
  await flush();
  return total;
}

async function setStatus(p: Plan, section: string, fields: Record<string, unknown>) {
  await pool.query(
    `INSERT INTO torah.sefaria_import (title, language, section, categories, planned_version, version_title, json_url, status, segments, bytes, attempts, error, remote_etag, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, now())
     ON CONFLICT (title, language) DO UPDATE SET
       section = EXCLUDED.section, categories = EXCLUDED.categories, planned_version = EXCLUDED.planned_version,
       version_title = EXCLUDED.version_title, json_url = EXCLUDED.json_url, status = EXCLUDED.status,
       segments = EXCLUDED.segments, bytes = EXCLUDED.bytes,
       attempts = torah.sefaria_import.attempts + EXCLUDED.attempts, error = EXCLUDED.error,
       remote_etag = COALESCE(EXCLUDED.remote_etag, torah.sefaria_import.remote_etag), updated_at = now()`,
    [p.title, p.lang, section, p.categories, p.entry?.versionTitle ?? null,
     (fields.used as BookEntry | undefined)?.versionTitle ?? p.entry?.versionTitle ?? null,
     (fields.used as BookEntry | undefined)?.json_url ?? p.entry?.json_url ?? null,
     fields.status, fields.segments ?? null, fields.bytes ?? null, fields.attempts ?? 0, fields.error ?? null,
     (fields.etag as string | null | undefined) ?? null],
  );
}

export async function ingestSection(
  section: string,
  opts: { dryRun?: boolean; force?: boolean; withCommentary?: boolean; only?: string[]; match?: string } = {},
) {
  const plans = await planSection(section, opts);
  const titles = new Set(plans.map((p) => p.title)).size;
  log.info(`${section}: ${titles} libros × ${config.export.languages.join('+')} = ${plans.length} cargas`);

  if (opts.dryRun) {
    for (const p of plans) console.log(`  ${p.lang}  ${p.title.padEnd(40)} ${p.entry?.versionTitle ?? (p.error ? '— FALLA: ' + p.error : '— sin versión en este idioma')}  [${p.reason}]`);
    const byVersion = new Map<string, number>();
    for (const p of plans) byVersion.set(`${p.lang}  ${p.entry?.versionTitle ?? '(ninguna)'}`, (byVersion.get(`${p.lang}  ${p.entry?.versionTitle ?? '(ninguna)'}`) ?? 0) + 1);
    console.log('\nResumen de versiones elegidas:');
    for (const [k, n] of [...byVersion].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(4)}  ${k}`);
    return;
  }

  // Ya cargado = mismo libro, idioma y versión planificada (aunque al final se haya usado una alternativa).
  // Libros cuyas versiones vienen todas vacías también se saltan, salvo --force.
  const done = new Set(
    (await pool.query(
      `SELECT title || '|' || language || '|' || coalesce(planned_version, version_title) AS k FROM torah.sefaria_import
       WHERE status = 'done' OR (status = 'missing' AND planned_version IS NOT NULL)`,
    )).rows.map((r) => r.k as string),
  );
  const index = await loadIndex();
  let loaded = 0, skipped = 0, missing = 0, i = 0;
  for (const p of plans) {
    i++;
    const tag = `[${i}/${plans.length}] ${p.lang} ${p.title}`;
    if (p.error) {
      await setStatus(p, section, { status: 'failed', attempts: 1, error: p.error });
      recordFailure(`sefaria:bulk ${section} → ${p.lang} ${p.title}`, new Error(p.error));
      continue;
    }
    if (!p.entry) {
      await setStatus(p, section, { status: 'missing' });
      missing++;
      continue;
    }
    if (!opts.force && done.has(`${p.title}|${p.lang}|${p.entry.versionTitle}`)) {
      skipped++;
      continue;
    }
    try {
      let result: { used: BookEntry; n: number; bytes: number; etag: string | null } | undefined;
      for (const entry of [p.entry, ...p.alternatives]) {
        const { text: body, etag } = await fetchFile(downloadUrl(index, entry.json_url));
        const file = JSON.parse(body) as ExportFile;
        if (file.text === undefined) throw new Error(`el archivo de "${entry.versionTitle}" no trae el campo "text"`);
        let count = 0;
        for (const _ of walk(file.text, [], [])) count++;
        if (count === 0) {
          log.warn(`${tag}: "${entry.versionTitle}" viene vacía, se prueba la siguiente versión`);
          continue;
        }
        const n = await tx((c) => loadBook(c, p, entry, file));
        result = { used: entry, n, bytes: body.length, etag };
        break;
      }
      if (!result) {
        await setStatus(p, section, { status: 'missing', attempts: 1, error: 'todas las versiones de este idioma vienen vacías' });
        log.warn(`${tag}: todas las versiones vienen vacías; queda como "sin versión"`);
        missing++;
        continue;
      }
      await setStatus(p, section, { status: 'done', used: result.used, segments: result.n, bytes: result.bytes, attempts: 1, etag: result.etag });
      const alt = result.used === p.entry ? '' : `, en lugar de "${p.entry.versionTitle}" que venía vacía`;
      log.info(`${tag}: ${result.n} segmentos (${result.used.versionTitle}${alt})`);
      loaded++;
    } catch (e) {
      await setStatus(p, section, { status: 'failed', attempts: 1, error: (e as Error).message.slice(0, 500) });
      recordFailure(`sefaria:bulk ${section} → ${p.lang} ${p.title}`, e);
    }
  }
  log.info(`${section}: ${loaded} cargados, ${skipped} ya estaban, ${missing} sin versión en ese idioma`);
}

/** Lista las secciones disponibles (dos primeros niveles de categorías) con su cantidad de libros. */
export async function listSections() {
  const index = await loadIndex();
  const count = new Map<string, Set<string>>();
  for (const b of index.books) {
    if (b.categories.some((c) => COMMENTARY.test(c))) continue;
    for (const depth of [1, 2]) {
      if (b.categories.length < depth) continue;
      const key = b.categories.slice(0, depth).join('/');
      if (!count.has(key)) count.set(key, new Set());
      count.get(key)!.add(b.title);
    }
  }
  for (const [k, s] of [...count].sort()) console.log(`${k.includes('/') ? '    ' : ''}${k.padEnd(50)} ${String(s.size).padStart(5)} libros`);
}
