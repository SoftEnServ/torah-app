/**
 * Etiquetado palabra por palabra del Tanaj (Open Scriptures Hebrew Bible, OSHB).
 *
 * Fuentes (GitHub, CC BY 4.0 · crédito: "Open Scriptures Hebrew Bible Project"; el texto WLC es de dominio público):
 *   - morphhb/wlc/<Libro>.xml       cada palabra con su lema (número de Strong aumentado) y su morfología
 *   - HebrewLexicon/LexicalIndex.xml cada lema aumentado → forma de diccionario y su acepción breve (BDB)
 *   - HebrewLexicon/HebrewStrong.xml diccionario de Strong: significados y usos en inglés
 * Y luego la glosa de cada palabra en su contexto, de STEPBible TAHOT (ver tahot.ts).
 *
 * Carga las tablas oshb_lemma, oshb_strong y oshb_word. Cada libro va en su propia transacción y
 * se salta si su archivo no cambió desde la última carga (salvo --force).
 */
import type pg from 'pg';
import { config } from '../config.js';
import { pool, tx } from '../db.js';
import { log } from '../log.js';
import { recordFailure } from '../failures.js';
import { fetchFile } from '../sefaria/bulk.js';
import { describeMorph } from './morph.js';
import { translit } from '../util/translit.js';
import { TAHOT_FILES, tahotUrl, headEtag, parseTahot, applyTahot, rebuildGlossSummary } from './tahot.js';

/** Libro OSHB (OSIS) → título en Sefaria. La numeración de capítulos y versículos es la hebrea, igual que en Sefaria. */
export const OSHB_BOOKS: [string, string][] = [
  ['Gen', 'Genesis'], ['Exod', 'Exodus'], ['Lev', 'Leviticus'], ['Num', 'Numbers'], ['Deut', 'Deuteronomy'],
  ['Josh', 'Joshua'], ['Judg', 'Judges'], ['1Sam', 'I Samuel'], ['2Sam', 'II Samuel'], ['1Kgs', 'I Kings'],
  ['2Kgs', 'II Kings'], ['Isa', 'Isaiah'], ['Jer', 'Jeremiah'], ['Ezek', 'Ezekiel'], ['Hos', 'Hosea'],
  ['Joel', 'Joel'], ['Amos', 'Amos'], ['Obad', 'Obadiah'], ['Jonah', 'Jonah'], ['Mic', 'Micah'],
  ['Nah', 'Nahum'], ['Hab', 'Habakkuk'], ['Zeph', 'Zephaniah'], ['Hag', 'Haggai'], ['Zech', 'Zechariah'],
  ['Mal', 'Malachi'], ['Ps', 'Psalms'], ['Prov', 'Proverbs'], ['Job', 'Job'], ['Song', 'Song of Songs'],
  ['Ruth', 'Ruth'], ['Lam', 'Lamentations'], ['Eccl', 'Ecclesiastes'], ['Esth', 'Esther'], ['Dan', 'Daniel'],
  ['Ezra', 'Ezra'], ['Neh', 'Nehemiah'], ['1Chr', 'I Chronicles'], ['2Chr', 'II Chronicles'],
];

const attr = (s: string, name: string) => s.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1] ?? null;
const unxml = (s: string) =>
  s.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ').trim();

type Word = {
  chapter: number; verse: number; position: number; word_id: string | null;
  surface: string; morphemes: string[]; lemma_raw: string | null; lemma: string | null; strong: number | null;
  prefixes: string[]; morph: string | null; morph_desc: string | null; ketiv: string | null;
  translit_en: string | null; translit_es: string | null;
};

/**
 * Separa el lema OSHB: "c/d/776" → prefijos [c,d] y lema "776"; "1254 a" → lema "1254 a", strong 1254.
 * Una preposición sola con sufijo ("l" en לִי) tiene por lema su propia letra: lema "l", sin prefijos.
 */
function splitLemma(raw: string | null) {
  const parts = (raw ?? '').split('/').map((p) => p.trim()).filter(Boolean);
  let prefixes = parts.filter((p) => /^[a-z]$/.test(p));
  let main = parts.find((p) => /^\d/.test(p)) ?? null;
  if (!main && prefixes.length) {
    main = prefixes[prefixes.length - 1];
    prefixes = prefixes.slice(0, -1);
  }
  const lemma = main ? main.replace(/\+$/, '') : null;
  const strong = lemma && /^\d/.test(lemma) ? Number.parseInt(lemma, 10) : null;
  return { lemma, strong, prefixes };
}

function makeWord(a: string, text: string, chapter: number, verse: number, position: number, ketiv: string | null): Word {
  const lemma_raw = attr(a, 'lemma');
  const morph = attr(a, 'morph');
  const { lemma, strong, prefixes } = splitLemma(lemma_raw);
  const surface = text.replace(/\//g, '');
  return {
    chapter, verse, position, word_id: attr(a, 'id'), surface, morphemes: text.split('/'),
    lemma_raw, lemma, strong, prefixes, morph, morph_desc: describeMorph(morph), ketiv,
    translit_en: translit(text, 'en'), translit_es: translit(text, 'es'),
  };
}

/**
 * Una palabra <w>. Puede traer dentro una letra especial: <seg type="x-large">ע</seg> (la ע grande de שְׁמַע
 * en Deuteronomio 6:4), x-small o x-suspended. La etiqueta se quita y la letra queda en la palabra.
 */
const W = String.raw`<w\b([^>]*)>((?:[^<]|<seg\b[^>]*>[^<]*<\/seg>)*)<\/w>`;
const stripSeg = (s: string) => s.replace(/<\/?seg\b[^>]*>/g, '');

/** Recorre el XML de un libro. Donde hay ketiv/qere, guarda la palabra que se lee (qere) y el ketiv aparte. */
export function parseBook(xml: string): Word[] {
  const out: Word[] = [];
  for (const v of xml.matchAll(/<verse osisID="[^".]+\.(\d+)\.(\d+)">([\s\S]*?)<\/verse>/g)) {
    const chapter = Number(v[1]);
    const verse = Number(v[2]);
    let pos = 0;
    let pendingKetiv: { a: string; text: string } | null = null;
    const flush = () => {
      if (pendingKetiv) out.push(makeWord(pendingKetiv.a, pendingKetiv.text, chapter, verse, ++pos, pendingKetiv.text));
      pendingKetiv = null;
    };
    for (const t of v[3].matchAll(new RegExp(String.raw`<note\b[^>]*>[\s\S]*?<\/note>|` + W, 'g'))) {
      if (t[0].startsWith('<note')) {
        const qere = t[0].match(/<rdg type="x-qere">([\s\S]*?)<\/rdg>/);
        if (qere && pendingKetiv) {
          const k: { a: string; text: string } = pendingKetiv;
          pendingKetiv = null;
          let first = true;
          for (const q of qere[1].matchAll(new RegExp(W, 'g'))) {
            out.push(makeWord(q[1], stripSeg(q[2]), chapter, verse, ++pos, first ? k.text.replace(/\//g, '') : null));
            first = false;
          }
        }
        continue;
      }
      flush();
      const text = stripSeg(t[2]);
      if (attr(t[1], 'type') === 'x-ketiv') pendingKetiv = { a: t[1], text };
      else out.push(makeWord(t[1], text, chapter, verse, ++pos, null));
    }
    flush();
  }
  return out;
}

// ------------------------------------------------------------------ diccionarios

async function loadLexicons(c: pg.PoolClient) {
  const base = config.oshb.lexiconUrl;
  const [index, strong] = await Promise.all([fetchFile(`${base}/LexicalIndex.xml`), fetchFile(`${base}/HebrewStrong.xml`)]);

  // Lemas aumentados ("1254 a") con su acepción breve
  const lemmas = new Map<string, any>();
  for (const p of index.text.matchAll(/<part xml:lang="(\w+)">([\s\S]*?)<\/part>/g)) {
    for (const e of p[2].matchAll(/<entry id="([^"]+)">([\s\S]*?)<\/entry>/g)) {
      const body = e[2];
      const x = body.match(/<xref\b([^>]*)\/>/)?.[1] ?? '';
      const s = attr(x, 'strong');
      if (!s) continue;
      const aug = attr(x, 'aug');
      const key = aug ? `${s} ${aug}` : s;            // las letras b, c, d, k, l, m, s, i son las preposiciones y partículas
      const w = body.match(/<w\b([^>]*)>([^<]*)<\/w>/);
      const def = body.match(/<def>([\s\S]*?)<\/def>/)?.[1];
      const prev = lemmas.get(key);
      if (prev) { // varias entradas para el mismo lema: se suman sus acepciones
        if (def && !prev.gloss?.split('; ').includes(unxml(def))) prev.gloss = [prev.gloss, unxml(def)].filter(Boolean).join('; ');
        continue;
      }
      lemmas.set(key, {
        lemma: key, strong: /^\d+$/.test(s) ? Number(s) : null, aug, language: p[1], headword: w?.[2] ?? null, xlit: w ? attr(w[1], 'xlit') : null,
        pos: body.match(/<pos>([^<]*)<\/pos>/)?.[1] ?? null, gloss: def ? unxml(def) : null,
        bdb: attr(x, 'bdb'), twot: attr(x, 'twot'), root: attr(body.match(/<etym\b[^>]*>/)?.[0] ?? '', 'root'),
        translit_en: w ? translit(w[2], 'en') : null, translit_es: w ? translit(w[2], 'es') : null,
      });
    }
  }

  // Diccionario de Strong
  const strongs: any[] = [];
  for (const e of strong.text.matchAll(/<entry id="H(\d+)">([\s\S]*?)<\/entry>/g)) {
    const body = e[2];
    const w = body.match(/<w\b([^>]*)>([^<]*)<\/w>/);
    const meaning = body.match(/<meaning>([\s\S]*?)<\/meaning>/)?.[1] ?? null;
    strongs.push({
      strong: Number(e[1]), headword: w?.[2] ?? null, xlit: w ? attr(w[1], 'xlit') : null, pron: w ? attr(w[1], 'pron') : null,
      pos: w ? attr(w[1], 'pos') : null, language: w ? attr(w[1], 'xml:lang') : null,
      meaning: meaning ? unxml(meaning) : null,
      defs: meaning ? [...meaning.matchAll(/<def>([\s\S]*?)<\/def>/g)].map((d) => unxml(d[1])) : [],
      usage: unxml(body.match(/<usage>([\s\S]*?)<\/usage>/)?.[1] ?? '') || null,
      source: unxml(body.match(/<source>([\s\S]*?)<\/source>/)?.[1] ?? '') || null,
    });
  }

  // El Nombre: los diccionarios cristianos dicen "Jehovah"; aquí, como en las traducciones judías.
  const NAME: Record<number, string> = {
    3068: 'the LORD (the Name, read Adonai)',
    3069: 'GOD (the Name, read Elohim)',
  };
  for (const l of lemmas.values()) {
    if (!NAME[l.strong]) continue;
    l.gloss = NAME[l.strong];
    if (l.strong === 3068) { // el diccionario lo trae sin vocales; se usa la vocalización habitual
      l.headword = 'יְהוָה';
      l.translit_en = l.translit_es = 'Adonai';
    }
  }
  // "Jehovah-Jireh" → "Adonai-Yireh"; "Jehovah" (y "Jeho-vah", cortado en el original) → "the LORD"
  const fix = (t: string | null) =>
    t?.replace(/\bJeho-?vah-?(?=[A-Za-z])/g, 'Adonai-').replace(/\bJeho-?vah\b/g, 'the LORD').replace(/\bJah\b/g, 'Yah') ?? null;
  for (const e of strongs) {
    e.meaning = fix(e.meaning);
    e.usage = fix(e.usage);
    e.defs = NAME[e.strong] ? [NAME[e.strong]] : e.defs.map((d: string) => fix(d));
  }

  await c.query('DELETE FROM oshb_lemma');
  await c.query('DELETE FROM oshb_strong');
  const rows = [...lemmas.values()];
  for (let i = 0; i < rows.length; i += 2000) {
    await c.query(
      `INSERT INTO oshb_lemma (lemma, strong, aug, language, headword, xlit, pos, gloss, bdb, twot, root, translit_en, translit_es)
       SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(lemma text, strong int, aug text, language text, headword text,
         xlit text, pos text, gloss text, bdb text, twot text, root text, translit_en text, translit_es text)`,
      [JSON.stringify(rows.slice(i, i + 2000))],
    );
  }
  for (let i = 0; i < strongs.length; i += 2000) {
    await c.query(
      `INSERT INTO oshb_strong (strong, headword, xlit, pron, pos, language, meaning, defs, usage, source)
       SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(strong int, headword text, xlit text, pron text, pos text,
         language text, meaning text, defs text[], usage text, source text)`,
      [JSON.stringify(strongs.slice(i, i + 2000))],
    );
  }
  log.info(`oshb: ${rows.length} lemas, ${strongs.length} entradas de Strong`);
  return `${index.etag}|${strong.etag}`;
}

// ------------------------------------------------------------------ comando

export async function ingestOshb(opts: { only?: string[]; force?: boolean }) {
  const wanted = opts.only?.length
    ? OSHB_BOOKS.filter(([osis, title]) => opts.only!.some((o) => o === osis || o.toLowerCase() === title.toLowerCase()))
    : OSHB_BOOKS;
  if (opts.only?.length && wanted.length !== opts.only.length) {
    throw new Error(`Libro desconocido en --only. Usa el nombre de Sefaria o el código OSHB: ${OSHB_BOOKS.map((b) => b[0]).join(', ')}`);
  }
  const done = new Map<string, string | null>(
    (await pool.query(`SELECT source, etag FROM oshb_import`)).rows.map((r) => [r.source, r.etag]),
  );

  // 1. Diccionarios (siempre se revisan: son dos archivos)
  try {
    await tx(async (c) => {
      const etag = await loadLexicons(c);
      await c.query(
        `INSERT INTO oshb_import (source, rows_loaded, etag) VALUES ('lexicon', (SELECT count(*) FROM oshb_lemma), $1)
         ON CONFLICT (source) DO UPDATE SET rows_loaded = EXCLUDED.rows_loaded, etag = EXCLUDED.etag, loaded_at = now()`,
        [etag],
      );
    });
  } catch (e) {
    recordFailure('oshb: diccionarios', e);
  }

  // 2. Libros
  let loaded = 0;
  let skipped = 0;
  const reloaded = new Set<string>();
  for (const [osis, title] of wanted) {
    try {
      const { text, etag } = await fetchFile(`${config.oshb.textUrl}/${osis}.xml`);
      if (!opts.force && etag && done.get(title) === etag) {
        skipped++;
        continue;
      }
      const words = parseBook(text);
      if (!words.length) throw new Error('el archivo no trae palabras');
      await tx(async (c) => {
        await c.query('DELETE FROM oshb_word WHERE book = $1', [title]);
        for (let i = 0; i < words.length; i += 2000) {
          await c.query(
            `INSERT INTO oshb_word (book, book_order, chapter, verse, position, word_id, surface, morphemes, lemma_raw, lemma, strong,
                prefixes, morph, morph_desc, ketiv, translit_en, translit_es)
             SELECT $1, $3, x.* FROM jsonb_to_recordset($2::jsonb) AS x(chapter int, verse int, position int, word_id text,
                surface text, morphemes text[], lemma_raw text, lemma text, strong int, prefixes text[], morph text,
                morph_desc text, ketiv text, translit_en text, translit_es text)`,
            [title, JSON.stringify(words.slice(i, i + 2000)), OSHB_BOOKS.findIndex((b) => b[1] === title) + 1],
          );
        }
        await c.query(
          `INSERT INTO oshb_import (source, rows_loaded, etag) VALUES ($1, $2, $3)
           ON CONFLICT (source) DO UPDATE SET rows_loaded = EXCLUDED.rows_loaded, etag = EXCLUDED.etag, loaded_at = now()`,
          [title, words.length, etag],
        );
      });
      loaded++;
      reloaded.add(title);
      log.info(`oshb: ${title} — ${words.length} palabras`);
    } catch (e) {
      recordFailure(`oshb: ${title}`, e);
    }
  }
  log.info(`oshb: ${loaded} libro(s) cargado(s), ${skipped} sin cambios`);

  // 3. Glosas en contexto (TAHOT): para los libros recién cargados, o si el archivo de TAHOT cambió
  const titles = new Set(wanted.map((b) => b[1]));
  let glossed = 0;
  for (const file of TAHOT_FILES) {
    const books = file.books.filter(([, title]) => titles.has(title));
    if (!books.length) continue;
    const source = `tahot:${file.name}`;
    const url = tahotUrl(file.name);
    try {
      const head = await headEtag(url);
      const pending = books.filter(([, t]) => reloaded.has(t));
      if (!opts.force && head && done.get(source) === head && !pending.length) continue;
      const { text, etag } = await fetchFile(url);
      const verses = parseTahot(text, new Map(file.books));
      const todo = opts.force || done.get(source) !== etag ? books : pending;
      for (const [, title] of todo) {
        await tx(async (c) => {
          const r = await applyTahot(c, title, verses);
          log.info(`oshb: ${title} — glosa en contexto en ${r.glossed} de ${r.total} palabras`);
          if (r.total && r.glossed / r.total < 0.95) log.warn(`oshb: ${title} — menos del 95% de las palabras quedó con glosa`);
        });
        glossed++;
      }
      // Se registra la versión solo si quedaron todos sus libros (no solo los pedidos con --only)
      if (books.length === file.books.length) {
        await pool.query(
          `INSERT INTO oshb_import (source, rows_loaded, etag) VALUES ($1, $2, $3)
           ON CONFLICT (source) DO UPDATE SET rows_loaded = EXCLUDED.rows_loaded, etag = EXCLUDED.etag, loaded_at = now()`,
          [source, verses.size, etag],
        );
      }
    } catch (e) {
      recordFailure(`oshb: glosas TAHOT ${file.name}`, e);
    }
  }
  if (glossed) {
    try {
      await tx((c) => rebuildGlossSummary(c));
    } catch (e) {
      recordFailure('oshb: resumen de glosas', e);
    }
  }
}
