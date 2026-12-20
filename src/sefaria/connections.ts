/**
 * Conexiones entre textos desde la exportación de Sefaria (links/links0.csv … linksN.csv).
 *
 * Cada fila del CSV: Citation 1, Citation 2, Conection Type, Text 1, Text 2, Category 1, Category 2.
 * Unas 300.000 conexiones por archivo. Cada archivo se guarda en una transacción y queda registrado
 * en torah.text_link_import: si la carga se corta, al repetirla se salta lo ya cargado.
 *
 * Por defecto se guardan solo las conexiones cuyos DOS libros están cargados en la base (lo que la app
 * puede mostrar). Con --all se guardan todas. Si después cargas más libros, repite con --force.
 */
import { pool, tx } from '../db.js';
import { log } from '../log.js';
import { recordFailure } from '../failures.js';
import { parseCsv } from '../util/csv.js';
import { loadIndex, fetchFile, downloadUrl } from './bulk.js';
import type { BooksIndex, SpecialFile } from './bulk.js';
import { parseRef, pgArray } from './refs.js';

const COLUMNS = ['Citation 1', 'Citation 2', 'Conection Type', 'Text 1', 'Text 2', 'Category 1', 'Category 2'];
const BATCH = 5000;

type Batch = Record<'type' | 'ref1' | 'book1' | 'node1' | 's1' | 'e1' | 'cat1' | 'ref2' | 'book2' | 'node2' | 's2' | 'e2' | 'cat2', (string | null)[]>;
const emptyBatch = (): Batch => ({ type: [], ref1: [], book1: [], node1: [], s1: [], e1: [], cat1: [], ref2: [], book2: [], node2: [], s2: [], e2: [], cat2: [] });

/** Archivos de conexiones del índice, en orden (links0, links1, …). */
export function linkFiles(index: BooksIndex): SpecialFile[] {
  return (index.special_files ?? [])
    .filter((f) => /^links\/links\d+\.csv$/.test(f.path))
    .sort((a, b) => Number(a.path.match(/\d+/)![0]) - Number(b.path.match(/\d+/)![0]));
}

/** Libros con texto cargado (filtro por defecto de las conexiones). */
export async function loadedBooks(): Promise<Set<string>> {
  return new Set((await pool.query(`SELECT DISTINCT book_title FROM torah.sefaria_version`)).rows.map((r) => r.book_title));
}

/**
 * Carga (o recarga) un archivo de conexiones completo en una transacción.
 * Si falla, queda registrado como 'failed' y el error se propaga.
 */
export async function loadLinkFile(index: BooksIndex, f: SpecialFile, loaded: Set<string>, onlyLoaded: boolean) {
  try {
    const { text, etag } = await fetchFile(downloadUrl(index, f.url), 600_000);
    let read = 0, kept = 0, unparsed = 0, header = true;
    await tx(async (c) => {
      await c.query(`DELETE FROM torah.text_link WHERE source_file = $1`, [f.path]);
      let b = emptyBatch();
      const flush = async () => {
        if (!b.ref1.length) return;
        await c.query(
          `INSERT INTO torah.text_link (source_file, link_type, ref1, book1, node1, start1, end1, category1,
                                        ref2, book2, node2, start2, end2, category2)
           SELECT $1, t, r1, b1, n1, s1::int[], e1::int[], c1, r2, b2, n2, s2::int[], e2::int[], c2
           FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[],
                       $9::text[], $10::text[], $11::text[], $12::text[], $13::text[], $14::text[])
                AS u(t, r1, b1, n1, s1, e1, c1, r2, b2, n2, s2, e2, c2)`,
          [f.path, b.type, b.ref1, b.book1, b.node1, b.s1, b.e1, b.cat1, b.ref2, b.book2, b.node2, b.s2, b.e2, b.cat2],
        );
        b = emptyBatch();
      };
      for (const row of parseCsv(text)) {
        if (header) {
          header = false;
          if (row.join('|') !== COLUMNS.join('|')) throw new Error(`columnas inesperadas: ${row.join(', ')}`);
          continue;
        }
        read++;
        const [ref1, ref2, type, book1, book2, cat1, cat2] = row;
        if (!ref1 || !ref2 || !book1 || !book2) continue;
        if (onlyLoaded && !(loaded.has(book1) && loaded.has(book2))) continue;
        const p1 = parseRef(ref1, book1);
        const p2 = parseRef(ref2, book2);
        if (!p1 || !p2) unparsed++;
        b.type.push(type || null);
        b.ref1.push(ref1); b.book1.push(book1); b.node1.push(p1?.node ?? ''); b.s1.push(pgArray(p1?.start ?? null)); b.e1.push(pgArray(p1?.end ?? null)); b.cat1.push(cat1 || null);
        b.ref2.push(ref2); b.book2.push(book2); b.node2.push(p2?.node ?? ''); b.s2.push(pgArray(p2?.start ?? null)); b.e2.push(pgArray(p2?.end ?? null)); b.cat2.push(cat2 || null);
        kept++;
        if (b.ref1.length >= BATCH) await flush();
      }
      await flush();
      await c.query(
        `INSERT INTO torah.text_link_import (source_file, status, rows_read, rows_kept, rows_unparsed, only_loaded, error, remote_etag, updated_at)
         VALUES ($1,'done',$2,$3,$4,$5,NULL,$6, now())
         ON CONFLICT (source_file) DO UPDATE SET status = 'done', rows_read = EXCLUDED.rows_read, rows_kept = EXCLUDED.rows_kept,
           rows_unparsed = EXCLUDED.rows_unparsed, only_loaded = EXCLUDED.only_loaded, error = NULL,
           remote_etag = EXCLUDED.remote_etag, updated_at = now()`,
        [f.path, read, kept, unparsed, onlyLoaded, etag],
      );
    });
    return { read, kept, unparsed };
  } catch (e) {
    await pool.query(
      `INSERT INTO torah.text_link_import (source_file, status, only_loaded, error, updated_at) VALUES ($1,'failed',$2,$3, now())
       ON CONFLICT (source_file) DO UPDATE SET status = 'failed', error = EXCLUDED.error, updated_at = now()`,
      [f.path, onlyLoaded, (e as Error).message.slice(0, 500)],
    );
    throw e;
  }
}

export async function ingestConnections(opts: { all?: boolean; force?: boolean } = {}) {
  const onlyLoaded = !opts.all;
  const index = await loadIndex();
  const files = linkFiles(index);
  if (!files.length) throw new Error('El índice de la exportación no trae archivos de conexiones (links/linksN.csv).');

  const loaded = await loadedBooks();
  const done = new Set<string>(
    (await pool.query(`SELECT source_file FROM torah.text_link_import WHERE status = 'done' AND only_loaded = $1`, [onlyLoaded]))
      .rows.map((r) => r.source_file),
  );
  log.info(`conexiones: ${files.length} archivos (${(files.reduce((s, f) => s + f.size, 0) / 1e6).toFixed(0)} MB); ` +
    `${onlyLoaded ? `solo entre los ${loaded.size} libros cargados` : 'todas'}`);

  let totalKept = 0;
  for (const [i, f] of files.entries()) {
    const tag = `[${i + 1}/${files.length}] ${f.path}`;
    if (!opts.force && done.has(f.path)) {
      log.info(`${tag}: ya estaba`);
      continue;
    }
    try {
      const { read, kept, unparsed } = await loadLinkFile(index, f, loaded, onlyLoaded);
      totalKept += kept;
      log.info(`${tag}: ${kept} de ${read} conexiones guardadas${unparsed ? ` (${unparsed} con referencias sin interpretar)` : ''}`);
    } catch (e) {
      recordFailure(`sefaria:connections ${f.path}`, e);
    }
  }
  log.info(`conexiones: ${totalKept} guardadas en esta ejecución`);
}
