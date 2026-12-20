/**
 * Estructura de cada libro desde la exportación de Sefaria (schemas/{título}.json):
 *   - torah.sefaria_book: nombres de secciones en hebreo, largos, descripción, autores, schema completo.
 *   - torah.sefaria_alt_section: divisiones alternativas (parashot y aliyot de la Torá, perakim del
 *     Talmud, etc.), cada una con su rango en posiciones comparables con sefaria_segment.address.
 *
 * Solo procesa libros con texto cargado. Un libro ya procesado se salta, salvo --force.
 */
import type pg from 'pg';
import { pool, tx, json } from '../db.js';
import { log } from '../log.js';
import { recordFailure } from '../failures.js';
import { loadIndex, fetchFile, downloadUrl } from './bulk.js';
import type { BooksIndex } from './bulk.js';
import { parseRef, pgArray } from './refs.js';

type Title = { lang: string; text: string; primary?: boolean };
type AltNode = {
  nodeType?: string;
  title?: string;
  heTitle?: string;
  sharedTitle?: string;
  titles?: Title[];
  wholeRef?: string;
  refs?: unknown[];
  nodes?: AltNode[];
  [k: string]: unknown;
};
type Schema = {
  title: string;
  heTitle?: string;
  enShortDesc?: string;
  heShortDesc?: string;
  authors?: unknown;
  compDateString?: unknown;
  schema?: { sectionNames?: string[]; heSectionNames?: string[]; addressTypes?: string[]; lengths?: number[] };
  alts?: Record<string, AltNode>;
  [k: string]: unknown;
};

const CONCURRENCY = 6;

const titleOf = (n: AltNode, lang: 'en' | 'he') =>
  n.titles?.find((t) => t.lang === lang && t.primary)?.text ??
  n.titles?.find((t) => t.lang === lang)?.text ??
  (lang === 'en' ? n.title ?? n.sharedTitle : n.heTitle) ??
  null;

/** Recorre una estructura alternativa y devuelve sus nodos con rango, en orden. */
function* leaves(n: AltNode): Generator<AltNode> {
  if (n.wholeRef) yield n;
  for (const child of n.nodes ?? []) yield* leaves(child);
}

async function saveBook(c: pg.PoolClient, book: string, s: Schema, etag: string | null): Promise<number> {
  await c.query(
    `UPDATE torah.sefaria_book SET
       he_title = COALESCE($2, he_title),
       section_names = COALESCE($3, section_names),
       he_section_names = $4,
       address_types = COALESCE($5, address_types),
       lengths = COALESCE($6, lengths),
       en_short_desc = COALESCE($7, en_short_desc),
       he_short_desc = COALESCE($8, he_short_desc),
       authors = COALESCE($9, authors),
       comp_date = COALESCE($10, comp_date),
       raw_index = $11,
       schema_etag = $12,
       schema_loaded_at = now(), updated_at = now()
     WHERE title = $1`,
    [book, s.heTitle ?? null, s.schema?.sectionNames ?? null, s.schema?.heSectionNames ?? null,
     s.schema?.addressTypes ?? null, Array.isArray(s.schema?.lengths) ? s.schema!.lengths : null,
     s.enShortDesc ?? null, s.heShortDesc ?? null, json(s.authors), json(s.compDateString), json(s), etag],
  );
  await c.query(`DELETE FROM torah.sefaria_alt_section WHERE book_title = $1`, [book]);
  let n = 0;
  for (const [structName, struct] of Object.entries(s.alts ?? {})) {
    let seq = 0;
    for (const node of leaves(struct)) {
      seq++;
      const parsed = parseRef(node.wholeRef!, book);
      const subRefs = (node.refs ?? []).flat(3).filter((r): r is string => typeof r === 'string');
      const { nodes: _omit, ...raw } = node;
      await c.query(
        `INSERT INTO torah.sefaria_alt_section
           (book_title, struct_name, seq, title_en, title_he, whole_ref, node, start_addr, end_addr, sub_refs, raw)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::int[],$9::int[],$10,$11)`,
        [book, structName, seq, titleOf(node, 'en'), titleOf(node, 'he'), node.wholeRef, parsed?.node ?? '',
         pgArray(parsed?.start ?? null), pgArray(parsed?.end ?? null), subRefs, json(raw)],
      );
      n++;
    }
  }
  return n;
}

/** URL del archivo de estructura de un libro, si existe en el índice. */
export function schemaUrlFor(index: BooksIndex): (book: string) => string | undefined {
  const urls = new Map((index.special_files ?? []).filter((f) => f.path.startsWith('schemas/')).map((f) => [f.path, f.url]));
  return (book) => urls.get(`schemas/${book.replace(/ /g, '_')}.json`);
}

/** Descarga y guarda la estructura de un libro. Devuelve cuántas divisiones alternativas tiene. */
export async function loadSchema(index: BooksIndex, book: string, url: string): Promise<number> {
  const { text, etag } = await fetchFile(downloadUrl(index, url), 120_000);
  const s = JSON.parse(text) as Schema;
  return tx((c) => saveBook(c, book, s, etag));
}

export async function ingestStructure(opts: { force?: boolean } = {}) {
  const index = await loadIndex();
  const urlFor = schemaUrlFor(index);
  const books: string[] = (
    await pool.query(
      `SELECT b.title FROM torah.sefaria_book b
       WHERE EXISTS (SELECT 1 FROM torah.sefaria_version v WHERE v.book_title = b.title)
         AND ($1 OR b.schema_loaded_at IS NULL)
       ORDER BY b.title`,
      [!!opts.force],
    )
  ).rows.map((r) => r.title);
  log.info(`estructura: ${books.length} libros por procesar`);

  let done = 0, noSchema = 0, sections = 0, next = 0;
  const worker = async () => {
    while (next < books.length) {
      const book = books[next++];
      const url = urlFor(book);
      if (!url) {
        noSchema++;
        continue;
      }
      try {
        const n = await loadSchema(index, book, url);
        sections += n;
        done++;
        if (done % 200 === 0) log.info(`  ${done}/${books.length} libros…`);
      } catch (e) {
        recordFailure(`sefaria:structure ${book}`, e);
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  log.info(`estructura: ${done} libros actualizados, ${sections} divisiones alternativas, ${noSchema} sin archivo de estructura`);
}
