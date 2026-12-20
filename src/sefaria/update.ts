/**
 * Actualización mensual desde la exportación de Sefaria (se regenera el día 2 de cada mes).
 *
 * Compara la huella (ETag) de cada archivo ya cargado con la actual del bucket, sin descargarlo,
 * y vuelve a cargar solo lo que cambió:
 *   - textos (torah.sefaria_import, status 'done'): un archivo por libro e idioma;
 *   - estructura (torah.sefaria_book con schema_loaded_at);
 *   - conexiones (torah.text_link_import): además carga archivos nuevos y borra los que ya no existen.
 *
 * Lo que no tiene huella todavía (cargado antes de la migración 006) solo la registra: línea base.
 * Libros que Sefaria agregue después NO se incorporan aquí: para eso se repite sefaria:bulk de la sección.
 */
import { pool, tx } from '../db.js';
import { log } from '../log.js';
import { recordFailure } from '../failures.js';
import { loadIndex, remoteEtag, fetchFile, downloadUrl, loadBook, walk } from './bulk.js';
import type { BooksIndex, BookEntry, ExportFile, Plan } from './bulk.js';
import { linkFiles, loadedBooks, loadLinkFile } from './connections.js';
import { schemaUrlFor, loadSchema } from './structure.js';

const CONCURRENCY = 8;

type Check<T> = { item: T; url: string; stored: string | null; current: string | 'missing' | null };

/** Consulta en paralelo la huella actual de cada archivo. */
async function checkAll<T>(index: BooksIndex, items: T[], urlOf: (t: T) => string, storedOf: (t: T) => string | null) {
  const out: Check<T>[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++];
      const url = urlOf(item);
      out.push({ item, url, stored: storedOf(item), current: await remoteEtag(index, url) });
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return {
    baseline: out.filter((c) => c.current && c.current !== 'missing' && !c.stored),
    changed: out.filter((c) => c.current && c.current !== 'missing' && c.stored && c.current !== c.stored),
    missing: out.filter((c) => c.current === 'missing'),
    unknown: out.filter((c) => c.current === null),
    total: out.length,
  };
}

type ImportRow = {
  title: string; language: 'he' | 'en'; section: string; categories: string[];
  planned_version: string | null; version_title: string; json_url: string; remote_etag: string | null;
};

async function updateTexts(index: BooksIndex, dryRun: boolean) {
  const rows: ImportRow[] = (await pool.query(
    `SELECT title, language, section, categories, planned_version, version_title, json_url, remote_etag
     FROM torah.sefaria_import WHERE status = 'done' AND json_url IS NOT NULL ORDER BY section, title, language`,
  )).rows;
  const r = await checkAll(index, rows, (x) => x.json_url, (x) => x.remote_etag);
  log.info(`textos: ${r.total} revisados — ${r.changed.length} cambiaron, ${r.baseline.length} sin huella previa, ` +
    `${r.missing.length} ya no existen, ${r.unknown.length} sin respuesta`);
  for (const m of r.missing) log.warn(`  ya no está en la exportación: ${m.item.language} ${m.item.title} (${m.item.version_title}); se conserva lo cargado`);
  if (dryRun) {
    for (const c of r.changed) console.log(`  cambiaría: ${c.item.section} → ${c.item.language} ${c.item.title}`);
    return;
  }
  for (const c of r.baseline) {
    await pool.query(`UPDATE torah.sefaria_import SET remote_etag = $3 WHERE title = $1 AND language = $2`,
      [c.item.title, c.item.language, c.current]);
  }
  let reloaded = 0;
  for (const [i, c] of r.changed.entries()) {
    const x = c.item;
    const tag = `[${i + 1}/${r.changed.length}] ${x.language} ${x.title}`;
    try {
      const { text, etag } = await fetchFile(downloadUrl(index, x.json_url));
      const file = JSON.parse(text) as ExportFile;
      let count = 0;
      for (const _ of walk(file.text, [], [])) count++;
      if (count === 0) throw new Error('la nueva versión del archivo viene vacía; se conserva lo cargado');
      const entry: BookEntry = { title: x.title, language: x.language === 'he' ? 'Hebrew' : 'English',
        versionTitle: x.version_title, categories: x.categories, json_url: x.json_url };
      const plan: Plan = { title: x.title, categories: x.categories, lang: x.language, entry, reason: 'actualización', alternatives: [] };
      const n = await tx((tc) => loadBook(tc, plan, entry, file));
      await pool.query(
        `UPDATE torah.sefaria_import SET segments = $3, bytes = $4, remote_etag = $5, error = NULL, updated_at = now()
         WHERE title = $1 AND language = $2`,
        [x.title, x.language, n, text.length, etag],
      );
      log.info(`${tag}: ${n} segmentos (actualizado)`);
      reloaded++;
    } catch (e) {
      recordFailure(`sefaria:update texto ${x.language} ${x.title}`, e);
    }
  }
  log.info(`textos: ${reloaded} libros actualizados`);
}

async function updateStructure(index: BooksIndex, dryRun: boolean) {
  const urlFor = schemaUrlFor(index);
  const rows: { title: string; schema_etag: string | null }[] = (await pool.query(
    `SELECT title, schema_etag FROM torah.sefaria_book WHERE schema_loaded_at IS NOT NULL ORDER BY title`,
  )).rows.filter((b) => urlFor(b.title));
  const r = await checkAll(index, rows, (b) => urlFor(b.title)!, (b) => b.schema_etag);
  log.info(`estructura: ${r.total} revisados — ${r.changed.length} cambiaron, ${r.baseline.length} sin huella previa`);
  if (dryRun) {
    for (const c of r.changed) console.log(`  cambiaría la estructura de: ${c.item.title}`);
    return;
  }
  for (const c of r.baseline) {
    await pool.query(`UPDATE torah.sefaria_book SET schema_etag = $2 WHERE title = $1`, [c.item.title, c.current]);
  }
  let n = 0;
  for (const c of r.changed) {
    try {
      await loadSchema(index, c.item.title, c.url);
      n++;
    } catch (e) {
      recordFailure(`sefaria:update estructura ${c.item.title}`, e);
    }
  }
  log.info(`estructura: ${n} libros actualizados`);
}

async function updateConnections(index: BooksIndex, dryRun: boolean) {
  const files = linkFiles(index);
  const rows: { source_file: string; remote_etag: string | null; only_loaded: boolean }[] = (await pool.query(
    `SELECT source_file, remote_etag, only_loaded FROM torah.text_link_import WHERE status = 'done'`,
  )).rows;
  if (!rows.length) {
    log.info('conexiones: no hay conexiones cargadas; nada que actualizar');
    return;
  }
  const onlyLoaded = rows.every((x) => x.only_loaded);
  const known = new Map(rows.map((x) => [x.source_file, x]));
  const inIndex = new Set(files.map((f) => f.path));
  const gone = rows.filter((x) => !inIndex.has(x.source_file)).map((x) => x.source_file);
  const fresh = files.filter((f) => !known.has(f.path));
  const r = await checkAll(index, files.filter((f) => known.has(f.path)), (f) => f.url, (f) => known.get(f.path)!.remote_etag);
  log.info(`conexiones: ${r.total} archivos revisados — ${r.changed.length} cambiaron, ${fresh.length} nuevos, ` +
    `${gone.length} ya no existen, ${r.baseline.length} sin huella previa`);
  if (dryRun) return;

  for (const c of r.baseline) {
    await pool.query(`UPDATE torah.text_link_import SET remote_etag = $2 WHERE source_file = $1`, [c.item.path, c.current]);
  }
  for (const path of gone) {
    await tx(async (c) => {
      await c.query(`DELETE FROM torah.text_link WHERE source_file = $1`, [path]);
      await c.query(`DELETE FROM torah.text_link_import WHERE source_file = $1`, [path]);
    });
    log.info(`  ${path}: ya no existe en la exportación; sus conexiones se borraron`);
  }
  const loaded = await loadedBooks();
  for (const f of [...r.changed.map((c) => c.item), ...fresh]) {
    try {
      const { read, kept } = await loadLinkFile(index, f, loaded, onlyLoaded);
      log.info(`  ${f.path}: ${kept} de ${read} conexiones guardadas (actualizado)`);
    } catch (e) {
      recordFailure(`sefaria:update conexiones ${f.path}`, e);
    }
  }
}

export async function updateFromExport(opts: { dryRun?: boolean } = {}) {
  const index = await loadIndex();
  await updateTexts(index, !!opts.dryRun);
  await updateStructure(index, !!opts.dryRun);
  await updateConnections(index, !!opts.dryRun);
  if (opts.dryRun) log.info('simulación: no se cambió nada');
}
