import type pg from 'pg';
import { config } from '../config.js';
import { pool, tx, json } from '../db.js';
import { log } from '../log.js';
import { sefariaGet, refPath } from './client.js';
import { recordFailure } from '../failures.js';
import { cleanText } from '../util/html.js';

export const TORAH_BOOKS = ['Genesis', 'Exodus', 'Leviticus', 'Numbers', 'Deuteronomy'];

type V3Version = {
  versionTitle: string;
  versionTitleInHebrew?: string;
  shortVersionTitle?: string;
  language: string;
  actualLanguage?: string;
  direction?: 'ltr' | 'rtl';
  isSource?: boolean;
  isPrimary?: boolean;
  license?: string;
  versionSource?: string;
  versionNotes?: string;
  priority?: number;
  text: unknown;
  [k: string]: unknown;
};
type V3Text = {
  ref: string;
  heRef?: string;
  indexTitle: string;
  heIndexTitle?: string;
  categories?: string[];
  primary_category?: string;
  textDepth?: number;
  sectionNames?: string[];
  addressTypes?: string[];
  lengths?: number[];
  order?: number[];
  versions: V3Version[];
  warnings?: unknown[];
};
type Shape = { book: string; heBook?: string; chapters: (number | object)[]; isComplex?: boolean; length?: number };

/** Recorre text (string | string[] | string[][]...) y produce [dirección, contenido] por segmento. */
function* flatten(text: unknown, prefix: number[]): Generator<[number[], string]> {
  if (typeof text === 'string') {
    yield [prefix, text];
  } else if (Array.isArray(text)) {
    for (let i = 0; i < text.length; i++) yield* flatten(text[i], [...prefix, i + 1]);
  }
}

async function upsertBook(c: pg.PoolClient, t: V3Text) {
  await c.query(
    `INSERT INTO torah.sefaria_book
       (title, he_title, categories, primary_category, section_names, address_types, text_depth, lengths, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now())
     ON CONFLICT (title) DO UPDATE SET
       he_title = COALESCE(EXCLUDED.he_title, torah.sefaria_book.he_title),
       categories = CASE WHEN cardinality(EXCLUDED.categories) > 0 THEN EXCLUDED.categories ELSE torah.sefaria_book.categories END,
       primary_category = COALESCE(EXCLUDED.primary_category, torah.sefaria_book.primary_category),
       section_names = EXCLUDED.section_names, address_types = EXCLUDED.address_types,
       text_depth = EXCLUDED.text_depth, lengths = EXCLUDED.lengths, updated_at = now()`,
    [t.indexTitle, t.heIndexTitle ?? null, t.categories ?? [], t.primary_category ?? null,
     t.sectionNames ?? null, t.addressTypes ?? null, t.textDepth ?? null, t.lengths ?? null],
  );
}

async function upsertVersion(c: pg.PoolClient, book: string, v: V3Version): Promise<number> {
  const { text: _omit, ...meta } = v;
  const r = await c.query(
    `INSERT INTO torah.sefaria_version
       (book_title, version_title, version_title_he, short_version_title, language, actual_language, direction,
        is_source, is_primary, license, version_source, version_notes, priority, raw, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14, now())
     ON CONFLICT (book_title, language, version_title) DO UPDATE SET
       version_title_he = EXCLUDED.version_title_he, short_version_title = EXCLUDED.short_version_title,
       actual_language = EXCLUDED.actual_language, direction = EXCLUDED.direction,
       is_source = EXCLUDED.is_source, is_primary = EXCLUDED.is_primary, license = EXCLUDED.license,
       version_source = EXCLUDED.version_source, version_notes = EXCLUDED.version_notes,
       priority = EXCLUDED.priority, raw = EXCLUDED.raw, updated_at = now()
     RETURNING id`,
    [book, v.versionTitle, v.versionTitleInHebrew ?? null, v.shortVersionTitle ?? null, v.language,
     v.actualLanguage ?? null, v.direction ?? null, v.isSource ?? null, v.isPrimary ?? null, v.license ?? null,
     v.versionSource ?? null, v.versionNotes ?? null, typeof v.priority === 'number' ? v.priority : null, json(meta)],
  );
  return r.rows[0].id;
}

/** Descarga un capítulo/sección (p.ej. 'Genesis 1') con todas las versiones configuradas. */
export async function ingestSection(book: string, section: number): Promise<number> {
  const ref = `${book} ${section}`;
  const t = await sefariaGet<V3Text>(`/api/v3/texts/${refPath(ref)}`, {
    version: config.sefaria.versions,
    return_format: config.sefaria.returnFormat,
  }, 'v3/texts');
  if (t.warnings?.length) log.warn(`${ref}: ${JSON.stringify(t.warnings).slice(0, 300)}`);
  const returned = t.versions?.length ?? 0;
  if (returned < config.sefaria.versions.length) {
    // Sefaria respondió 200 pero sin alguna de las versiones pedidas (nombre mal escrito o inexistente).
    recordFailure(
      `sefaria:texts ${ref}`,
      new Error(`se pidieron ${config.sefaria.versions.length} versiones y llegaron ${returned}: ` +
        `${config.sefaria.versions.join(' ; ')}`),
    );
    if (returned === 0) return 0;
  }

  let segments = 0;
  await tx(async (c) => {
    await upsertBook(c, t);
    for (const v of t.versions ?? []) {
      const versionId = await upsertVersion(c, t.indexTitle, v);
      for (const [address, content] of flatten(v.text, [section])) {
        if (address.length === 1) address.push(1); // ref de segmento único
        await c.query(
          `INSERT INTO torah.sefaria_segment (version_id, ref, address, content)
           VALUES ($1,$2,$3,$4)
           ON CONFLICT (version_id, node, address) DO UPDATE SET ref = EXCLUDED.ref, content = EXCLUDED.content`,
          [versionId, `${t.indexTitle} ${address.join(':')}`, address, cleanText(content)],
        );
        segments++;
      }
    }
  });
  return segments;
}

/** Descarga libros completos capítulo por capítulo usando /api/shape para saber cuántos hay. */
export async function ingestBooks(books: string[], opts: { fromChapter?: number; toChapter?: number } = {}) {
  for (const book of books) {
    let shapeRes: Shape | Shape[];
    try {
      shapeRes = await sefariaGet<Shape | Shape[]>(`/api/shape/${refPath(book)}`, {}, 'shape');
    } catch (e) {
      recordFailure(`sefaria:texts ${book} (estructura del libro)`, e);
      continue;
    }
    const shape = Array.isArray(shapeRes) ? shapeRes[0] : shapeRes;
    if (!shape || shape.isComplex || !shape.chapters.every((x) => typeof x === 'number')) {
      log.warn(`${book}: texto complejo (no capítulo/versículo); por ahora solo se soportan textos simples. Omitido.`);
      continue;
    }
    const total = shape.chapters.length;
    const from = Math.max(1, opts.fromChapter ?? 1);
    const to = Math.min(total, opts.toChapter ?? total);
    log.info(`${book}: capítulos ${from}–${to} de ${total}`);
    for (let ch = from; ch <= to; ch++) {
      try {
        const n = await ingestSection(book, ch);
        log.info(`  ${book} ${ch}: ${n} segmentos`);
      } catch (e) {
        recordFailure(`sefaria:texts ${book} ${ch}`, e);
      }
    }
  }
}

/** GET /api/links/{ref} → comentarios y conexiones de un capítulo o versículo. */
export async function ingestLinks(ref: string) {
  const links = await sefariaGet<any[]>(`/api/links/${refPath(ref)}`, { with_text: 0 }, 'links');
  let n = 0;
  for (const l of links) {
    if (!l._id) continue;
    await pool.query(
      `INSERT INTO torah.sefaria_link
         (id, anchor_ref, ref, source_ref, source_he_ref, index_title, collective_title, category, link_type,
          comp_date, commentary_num, raw, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, now())
       ON CONFLICT (id) DO UPDATE SET raw = EXCLUDED.raw, updated_at = now()`,
      [l._id, l.anchorRef ?? ref, l.ref, l.sourceRef ?? null, l.sourceHeRef ?? null, l.index_title ?? null,
       json(l.collectiveTitle), l.category ?? null, l.type ?? null, json(l.compDate),
       typeof l.commentaryNum === 'number' ? l.commentaryNum : null, json(l)],
    );
    n++;
  }
  log.info(`links ${ref}: ${n}`);
}
