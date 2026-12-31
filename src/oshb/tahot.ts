/**
 * Glosa en inglés de cada palabra del Tanaj *en su contexto* (STEPBible TAHOT, CC BY 4.0).
 *   Crédito: "Tyndale House, Cambridge / STEPBible.org", con enlace a https://STEPBible.github.io/STEPBible-Data
 *
 * OSHB da una sola glosa por lema (אֱלֹהִים = "gods"); TAHOT da la de cada aparición
 * (Génesis 1:1: "God"; 1:5 עֶרֶב: "evening"). Se guarda en las mismas filas de oshb_word.
 *
 * TAHOT numera las palabras a su manera, así que se alinean con OSHB versículo por versículo
 * comparando solo las consonantes. Las palabras que TAHOT reconstruye desde la Septuaginta (tipo X)
 * no están en el texto masorético y se omiten.
 */
import type pg from 'pg';
import { config } from '../config.js';
import { log } from '../log.js';

/** ETag del archivo sin descargarlo (null si no se pudo leer: entonces se descarga). */
export async function headEtag(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(30_000) });
    return res.ok ? res.headers.get('etag') : null;
  } catch {
    return null;
  }
}

/** Los 4 archivos de TAHOT y los códigos de libro que trae cada uno. */
export const TAHOT_FILES: { name: string; books: [string, string][] }[] = [
  { name: 'Gen-Deu', books: [['Gen', 'Genesis'], ['Exo', 'Exodus'], ['Lev', 'Leviticus'], ['Num', 'Numbers'], ['Deu', 'Deuteronomy']] },
  {
    name: 'Jos-Est',
    books: [['Jos', 'Joshua'], ['Jdg', 'Judges'], ['Rut', 'Ruth'], ['1Sa', 'I Samuel'], ['2Sa', 'II Samuel'], ['1Ki', 'I Kings'],
      ['2Ki', 'II Kings'], ['1Ch', 'I Chronicles'], ['2Ch', 'II Chronicles'], ['Ezr', 'Ezra'], ['Neh', 'Nehemiah'], ['Est', 'Esther']],
  },
  { name: 'Job-Sng', books: [['Job', 'Job'], ['Psa', 'Psalms'], ['Pro', 'Proverbs'], ['Ecc', 'Ecclesiastes'], ['Sng', 'Song of Songs']] },
  {
    name: 'Isa-Mal',
    books: [['Isa', 'Isaiah'], ['Jer', 'Jeremiah'], ['Lam', 'Lamentations'], ['Ezk', 'Ezekiel'], ['Dan', 'Daniel'], ['Hos', 'Hosea'],
      ['Jol', 'Joel'], ['Amo', 'Amos'], ['Oba', 'Obadiah'], ['Jon', 'Jonah'], ['Mic', 'Micah'], ['Nam', 'Nahum'], ['Hab', 'Habakkuk'],
      ['Zep', 'Zephaniah'], ['Hag', 'Haggai'], ['Zec', 'Zechariah'], ['Mal', 'Malachi']],
  },
];

export const tahotUrl = (name: string) =>
  `${config.oshb.tahotUrl}/TAHOT%20${name}%20-%20Translators%20Amalgamated%20Hebrew%20OT%20-%20STEPBible.org%20CC%20BY.txt`;

type TWord = { letters: string; gloss: string | null; fullgloss: string | null; dstrong: string | null };

/** Solo las consonantes: para comparar la misma palabra en las dos fuentes. */
const letters = (s: string) => s.replace(/[^\u05D0-\u05EA]/g, '');

/**
 * "<obj.>" → "(object marker)"; "[was]" → "was"; "<to> the" → "to the".
 * El Nombre se glosa como en las traducciones judías: "the LORD" (TAHOT pone "Yahweh").
 */
function cleanGloss(s: string | undefined) {
  if (!s) return null;
  const g = s
    .replace(/<obj\.?>/gi, '(object marker)')
    .replace(/[<>[\]]/g, '')
    .replace(/\bO Yahweh\b/g, 'O LORD')
    .replace(/\b(the )?Yahweh\b/g, 'the LORD')
    .replace(/\s+/g, ' ')
    .trim();
  return g || null;
}

/**
 * Lee un archivo TAHOT: Map "Genesis|1|1" → palabras del versículo en orden.
 * La referencia hebrea va entre paréntesis cuando difiere de la inglesa: "Mal.4.1(3.19)#01=L".
 */
export function parseTahot(text: string, books: Map<string, string>) {
  const verses = new Map<string, TWord[]>();
  const re = /^([1-3]?[A-Z][a-z]{1,2})\.(\d+)\.(\d+)(?:\((\d+)\.(\d+)\))?#\d+=(\S+)\t/;
  for (const line of text.split('\n')) {
    const m = re.exec(line);
    if (!m) continue;
    const book = books.get(m[1]);
    if (!book || m[6].startsWith('X')) continue;
    const ch = m[4] ?? m[2];
    const vs = m[5] ?? m[3];
    const f = line.split('\t');
    const hebrew = (f[1] ?? '').split('\\')[0]; // lo que sigue a "\" es puntuación (׃, ־, פ)
    // La raíz es la parte entre llaves de dStrongs; la glosa tiene una parte por morfema, en el mismo orden.
    const tags = (f[4] ?? '').replace(/\\H\d+\w*/g, '').split('/');
    const rootAt = tags.findIndex((t) => t.includes('{'));
    const parts = (f[3] ?? '').split('/');
    const key = `${book}|${ch}|${vs}`;
    if (!verses.has(key)) verses.set(key, []);
    verses.get(key)!.push({
      letters: letters(hebrew),
      gloss: cleanGloss(rootAt >= 0 && parts.length === tags.length ? parts[rootAt] : f[3]),
      fullgloss: cleanGloss(f[3]?.replace(/\//g, ' ')),
      dstrong: rootAt >= 0 ? tags[rootAt].replace(/[{}]/g, '').replace(/\+$/, '') : null,
    });
  }
  return verses;
}

/** Empareja las palabras OSHB y TAHOT de un versículo; tolera palabras de más o de menos en cualquiera de los dos. */
function align(a: string[], b: TWord[]): (TWord | null)[] {
  const out: (TWord | null)[] = new Array(a.length).fill(null);
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j].letters) { out[i++] = b[j++]; continue; }
    // una palabra unida en una fuente y separada en la otra (p.ej. por maqaf)
    if (i + 1 < a.length && a[i] + a[i + 1] === b[j].letters) { out[i] = out[i + 1] = b[j]; i += 2; j++; continue; }
    if (j + 1 < b.length && a[i] === b[j].letters + b[j + 1].letters) { out[i++] = b[j]; j += 2; continue; }
    let moved = false;
    for (let k = 1; k <= 3 && !moved; k++) {
      if (j + k < b.length && a[i] === b[j + k].letters) { j += k; moved = true; }
      else if (i + k < a.length && a[i + k] === b[j].letters) { i += k; moved = true; }
    }
    if (!moved) { i++; j++; }
  }
  return out;
}

/** Aplica las glosas de un archivo TAHOT a los libros pedidos. Devuelve palabras con glosa / total. */
export async function applyTahot(c: pg.PoolClient, book: string, verses: Map<string, TWord[]>) {
  const { rows } = await c.query(
    `SELECT chapter, verse, position, surface FROM oshb_word WHERE book = $1 ORDER BY chapter, verse, position`,
    [book],
  );
  const byVerse = new Map<string, typeof rows>();
  for (const r of rows) {
    const k = `${book}|${r.chapter}|${r.verse}`;
    if (!byVerse.has(k)) byVerse.set(k, []);
    byVerse.get(k)!.push(r);
  }
  const upd: any[] = [];
  for (const [k, ws] of byVerse) {
    const t = verses.get(k);
    if (!t) continue;
    const m = align(ws.map((w) => letters(w.surface)), t);
    ws.forEach((w, n) => {
      if (m[n]) upd.push({ chapter: w.chapter, verse: w.verse, position: w.position, ...m[n], letters: undefined });
    });
  }
  await c.query(`UPDATE oshb_word SET gloss_context = NULL, gloss_full = NULL, dstrong = NULL WHERE book = $1`, [book]);
  for (let i = 0; i < upd.length; i += 5000) {
    await c.query(
      `UPDATE oshb_word w SET gloss_context = x.gloss, gloss_full = x.fullgloss, dstrong = x.dstrong
       FROM jsonb_to_recordset($2::jsonb) AS x(chapter int, verse int, position int, gloss text, fullgloss text, dstrong text)
       WHERE w.book = $1 AND w.chapter = x.chapter AND w.verse = x.verse AND w.position = x.position`,
      [book, JSON.stringify(upd.slice(i, i + 5000))],
    );
  }
  return { glossed: upd.length, total: rows.length };
}

/** Recalcula el resumen de glosas por lema, que usa la búsqueda inglés → hebreo. */
export async function rebuildGlossSummary(c: pg.PoolClient) {
  await c.query('DELETE FROM oshb_gloss');
  await c.query(
    `INSERT INTO oshb_gloss (lemma, gloss, n)
     SELECT lemma, lower(gloss_context), count(*) FROM oshb_word
     WHERE lemma IS NOT NULL AND gloss_context IS NOT NULL AND gloss_context <> '(object marker)'
     GROUP BY 1, 2`,
  );
  const { rows } = await c.query('SELECT count(*)::int AS n FROM oshb_gloss');
  log.info(`oshb: resumen de glosas — ${rows[0].n} pares lema/glosa`);
}

