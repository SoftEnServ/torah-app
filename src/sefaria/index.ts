import { pool, json } from '../db.js';
import { log } from '../log.js';
import { sefariaGet } from './client.js';

type TocNode = {
  category?: string;
  contents?: TocNode[];
  title?: string;
  heTitle?: string;
  categories?: string[];
  primary_category?: string;
  corpus?: string;
  order?: number;
  enShortDesc?: string;
  heShortDesc?: string;
  authors?: unknown;
};

/** GET /api/index → catálogo completo de libros en torah.sefaria_book. */
export async function ingestSefariaIndex() {
  const toc = await sefariaGet<TocNode[]>('/api/index', { include_authors: 1 }, 'index');
  const books: TocNode[] = [];
  const walk = (nodes: TocNode[]) => {
    for (const n of nodes) {
      if (n.title && !n.category) books.push(n);
      if (n.contents) walk(n.contents);
    }
  };
  walk(toc);

  let n = 0;
  for (const b of books) {
    await pool.query(
      `INSERT INTO torah.sefaria_book
         (title, he_title, categories, primary_category, corpus, sort_order, en_short_desc, he_short_desc, authors, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now())
       ON CONFLICT (title) DO UPDATE SET
         he_title = EXCLUDED.he_title, categories = EXCLUDED.categories,
         primary_category = EXCLUDED.primary_category, corpus = EXCLUDED.corpus,
         sort_order = EXCLUDED.sort_order, en_short_desc = EXCLUDED.en_short_desc,
         he_short_desc = EXCLUDED.he_short_desc, authors = EXCLUDED.authors, updated_at = now()`,
      [
        b.title, b.heTitle ?? null, b.categories ?? [], b.primary_category ?? null, b.corpus ?? null,
        b.order != null ? Math.trunc(b.order) : null, b.enShortDesc ?? null, b.heShortDesc ?? null, json(b.authors),
      ],
    );
    n++;
  }
  log.info(`sefaria index: ${n} libros guardados`);
}
