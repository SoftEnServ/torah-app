/**
 * Temas y diccionarios desde el volcado oficial de la base de Sefaria (dump_small.tar.gz, ~3 GB).
 *
 * La API no sirve para esto en bloque (serían decenas de miles de llamadas), así que se usa el volcado
 * que Sefaria publica para desarrolladores. No hace falta MongoDB: los archivos .bson se leen directamente.
 *
 *   1. Descarga el volcado a SEFARIA_DUMP_DIR (reanuda si se corta). Si ya está y su huella no cambió, lo reutiliza.
 *   2. Recorre el .tar.gz sin descomprimirlo a disco y procesa solo estas colecciones:
 *      topics, topic_link_types, topic_links, lexicon, lexicon_entry, word_form.
 *   3. Cada colección se recarga completa en una transacción (si falla, queda la versión anterior).
 *   4. Al terminar bien, borra el archivo descargado (salvo --keep).
 *
 * Si el volcado no cambió desde la última carga, no hace nada (salvo --force).
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type pg from 'pg';
import { extract } from 'tar-stream';
import { BSON } from 'bson';
import { config } from '../config.js';
import { pool } from '../db.js';
import { log } from '../log.js';
import { recordFailure } from '../failures.js';
import { parseRef, pgArray } from './refs.js';

type Doc = Record<string, any>;
const BATCH = 2000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ descarga

async function remoteInfo(url: string): Promise<{ etag: string | null; size: number }> {
  const res = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} al consultar ${url}`);
  return { etag: res.headers.get('etag'), size: Number(res.headers.get('content-length') ?? 0) };
}

/** Descarga con reanudación (Range) y avance cada 5%. */
async function download(url: string, dest: string, size: number) {
  const part = `${dest}.part`;
  let lastPct = -1;
  for (let attempt = 1; ; attempt++) {
    const have = fs.existsSync(part) ? fs.statSync(part).size : 0;
    if (size && have >= size) break;
    try {
      const res = await fetch(url, { headers: have ? { Range: `bytes=${have}-` } : {} });
      if (!(res.ok || res.status === 206) || !res.body) throw new Error(`HTTP ${res.status}`);
      const append = have > 0 && res.status === 206;
      const counter = new (await import('node:stream')).Transform({
        transform(chunk, _enc, cb) {
          const done = (append ? have : 0) + (this as any)._n + chunk.length;
          (this as any)._n += chunk.length;
          const pct = size ? Math.floor((100 * done) / size / 5) * 5 : 0;
          if (pct !== lastPct) {
            lastPct = pct;
            log.info(`  descarga: ${pct}% (${(done / 1e9).toFixed(2)} GB)`);
          }
          cb(null, chunk);
        },
      });
      (counter as any)._n = 0;
      await pipeline(Readable.fromWeb(res.body as any), counter, fs.createWriteStream(part, { flags: append ? 'a' : 'w' }));
      if (!size || fs.statSync(part).size >= size) break;
      throw new Error('la descarga terminó incompleta');
    } catch (e) {
      if (attempt >= 8) throw e;
      log.warn(`descarga: ${(e as Error).message} — se reanuda (intento ${attempt + 1}/8)`);
      await sleep(2000 * attempt);
    }
  }
  fs.renameSync(part, dest);
}

// ------------------------------------------------------------------ lectura BSON

/** Recorre un flujo .bson (documentos concatenados, cada uno con su largo al inicio). */
async function* bsonDocs(stream: AsyncIterable<Buffer>): AsyncGenerator<Doc> {
  let buf: Buffer = Buffer.alloc(0);
  for await (const chunk of stream) {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    let off = 0;
    while (buf.length - off >= 4) {
      const len = buf.readInt32LE(off);
      if (buf.length - off < len) break;
      yield BSON.deserialize(buf.subarray(off, off + len), { promoteLongs: true, promoteValues: true });
      off += len;
    }
    buf = buf.subarray(off);
  }
  if (buf.length) throw new Error(`el archivo termina con ${buf.length} bytes sueltos (documento incompleto)`);
}

/** Convierte valores del volcado (ObjectId, fechas, BigInt…) a algo que JSON entienda. */
const toJson = (v: unknown) =>
  JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? Number(x) : x && x._bsontype === 'ObjectId' ? x.toHexString() : x));

const str = (v: unknown) => (typeof v === 'string' ? v : v == null ? null : String(v));
const strArr = (v: unknown) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : null);
const primaryTitle = (titles: any[] | undefined, lang: string) =>
  titles?.find((t) => t?.lang === lang && t?.primary)?.text ?? titles?.find((t) => t?.lang === lang)?.text ?? null;

// ------------------------------------------------------------------ carga por colección

/** Inserta filas por lotes con jsonb_to_recordset. */
class Inserter {
  rows: Doc[] = [];
  count = 0;
  constructor(private c: pg.PoolClient, private table: string, private cols: string) {}
  async add(row: Doc) {
    this.rows.push(row);
    if (this.rows.length >= BATCH) await this.flush();
  }
  async flush() {
    if (!this.rows.length) return;
    const names = this.cols.split(',').map((s) => s.trim().split(/\s+/)[0]).join(', ');
    await this.c.query(`INSERT INTO torah.${this.table} (${names}) SELECT ${names} FROM jsonb_to_recordset($1::jsonb) AS x(${this.cols})`,
      [toJson(this.rows)]);
    this.count += this.rows.length;
    this.rows = [];
  }
}

/** Busca el título de libro más largo con el que empieza una referencia ('Rashi on Genesis 1:1' → 'Rashi on Genesis'). */
function bookFinder(titles: Set<string>) {
  return (ref: string): string | null => {
    for (let i = ref.length; i > 0; i--) {
      if (i < ref.length && ref[i] !== ' ' && ref[i] !== ',') continue;
      const t = ref.slice(0, i);
      if (titles.has(t)) return t;
    }
    return null;
  };
}

type Handler = { tables: string[]; run: (docs: AsyncGenerator<Doc>, c: pg.PoolClient) => Promise<number> };

function handlers(findBook: (ref: string) => string | null): Record<string, Handler> {
  return {
    topics: {
      tables: ['topic'],
      async run(docs, c) {
        const ins = new Inserter(c, 'topic', `slug text, title_en text, title_he text, titles jsonb, subclass text,
          description_en text, description_he text, category_description jsonb, display_order int, num_sources int,
          should_display boolean, is_top_level boolean, image jsonb, properties jsonb, raw jsonb`);
        for await (const d of docs) {
          if (!d.slug) continue;
          await ins.add({
            slug: d.slug, title_en: primaryTitle(d.titles, 'en'), title_he: primaryTitle(d.titles, 'he'), titles: d.titles ?? null,
            subclass: str(d.subclass), description_en: str(d.description?.en), description_he: str(d.description?.he),
            category_description: d.categoryDescription ?? null, display_order: Number.isFinite(d.displayOrder) ? Math.trunc(d.displayOrder) : null,
            num_sources: Number.isFinite(d.numSources) ? Math.trunc(d.numSources) : null,
            should_display: typeof d.shouldDisplay === 'boolean' ? d.shouldDisplay : null,
            is_top_level: typeof d.isTopLevelDisplay === 'boolean' ? d.isTopLevelDisplay : null,
            image: d.image ?? null, properties: d.properties ?? null, raw: d,
          });
        }
        await ins.flush();
        return ins.count;
      },
    },
    topic_link_types: {
      tables: ['topic_link_type'],
      async run(docs, c) {
        const ins = new Inserter(c, 'topic_link_type', `slug text, inverse_slug text, display_en text, display_he text,
          inverse_display_en text, inverse_display_he text, should_display boolean, raw jsonb`);
        for await (const d of docs) {
          if (!d.slug) continue;
          await ins.add({
            slug: d.slug, inverse_slug: str(d.inverseSlug), display_en: str(d.displayName?.en), display_he: str(d.displayName?.he),
            inverse_display_en: str(d.inverseDisplayName?.en), inverse_display_he: str(d.inverseDisplayName?.he),
            should_display: typeof d.shouldDisplay === 'boolean' ? d.shouldDisplay : null, raw: d,
          });
        }
        await ins.flush();
        return ins.count;
      },
    },
    topic_links: {
      tables: ['topic_relation', 'topic_source'],
      async run(docs, c) {
        const rel = new Inserter(c, 'topic_relation', `from_topic text, to_topic text, link_type text, data_source text,
          is_judgement_call boolean, ord jsonb`);
        const src = new Inserter(c, 'topic_source', `topic text, ref text, book text, node text, start_addr int[], end_addr int[],
          link_type text, data_source text, title_en text, title_he text, prompt_en text, prompt_he text, ord jsonb, raw jsonb`);
        for await (const d of docs) {
          if (d.class === 'intraTopic' && d.fromTopic && d.toTopic) {
            await rel.add({ from_topic: d.fromTopic, to_topic: d.toTopic, link_type: d.linkType, data_source: str(d.dataSource),
              is_judgement_call: typeof d.isJudgementCall === 'boolean' ? d.isJudgementCall : null, ord: d.order ?? null });
          } else if (d.class === 'refTopic' && d.toTopic && typeof d.ref === 'string' && !d.is_sheet) {
            const book = findBook(d.ref);
            const p = book ? parseRef(d.ref, book) : null;
            const { expandedRefs: _e, charLevelData: _c, ...raw } = d;
            await src.add({
              topic: d.toTopic, ref: d.ref, book, node: p?.node ?? '',
              start_addr: p?.start ?? null, end_addr: p?.end ?? null,
              link_type: str(d.linkType), data_source: str(d.dataSource),
              title_en: str(d.descriptions?.en?.title), title_he: str(d.descriptions?.he?.title),
              prompt_en: str(d.descriptions?.en?.prompt), prompt_he: str(d.descriptions?.he?.prompt),
              ord: d.order ?? null, raw,
            });
          }
        }
        await rel.flush();
        await src.flush();
        log.info(`  topic_links: ${rel.count} relaciones entre temas, ${src.count} textos vinculados a temas`);
        return rel.count + src.count;
      },
    },
    lexicon: {
      tables: ['lexicon'],
      async run(docs, c) {
        const ins = new Inserter(c, 'lexicon', `name text, title text, language text, to_language text, source text,
          source_url text, attribution text, attribution_url text, raw jsonb`);
        for await (const d of docs) {
          if (!d.name) continue;
          await ins.add({ name: d.name, title: str(d.title), language: str(d.language), to_language: str(d.to_language),
            source: str(d.source), source_url: str(d.source_url), attribution: str(d.attribution),
            attribution_url: str(d.attribution_url), raw: d });
        }
        await ins.flush();
        return ins.count;
      },
    },
    lexicon_entry: {
      tables: ['lexicon_entry'],
      async run(docs, c) {
        const ins = new Inserter(c, 'lexicon_entry', `id text, lexicon text, headword text, alt_headwords text[], rid text,
          strong_number text, language_code text, transliteration text, content jsonb, raw jsonb`);
        for await (const d of docs) {
          if (!d.headword || !d.parent_lexicon) continue;
          const { _id, headword, parent_lexicon, content, ...rest } = d;
          await ins.add({
            id: _id?.toHexString?.() ?? String(_id), lexicon: parent_lexicon, headword,
            alt_headwords: strArr(d.alt_headwords), rid: str(d.rid), strong_number: str(d.strong_number),
            language_code: str(d.language_code), transliteration: str(d.transliteration),
            content: content ?? null, raw: rest,
          });
        }
        await ins.flush();
        return ins.count;
      },
    },
    word_form: {
      tables: ['word_form'],
      async run(docs, c) {
        const ins = new Inserter(c, 'word_form', `id text, form text, c_form text, lookups jsonb, refs text[], language_code text`);
        for await (const d of docs) {
          if (!d.form || !Array.isArray(d.lookups)) continue;
          await ins.add({ id: d._id?.toHexString?.() ?? String(d._id), form: d.form, c_form: str(d.c_form), lookups: d.lookups,
            refs: strArr(d.refs), language_code: str(d.language_code) });
        }
        await ins.flush();
        return ins.count;
      },
    },
  };
}

// ------------------------------------------------------------------ comando

export async function ingestDump(opts: { force?: boolean; keep?: boolean } = {}) {
  const url = config.dump.url;
  const info = await remoteInfo(url);
  log.info(`volcado: ${(info.size / 1e9).toFixed(2)} GB, huella ${info.etag}`);

  const prev = (await pool.query(`SELECT collection, status, dump_etag FROM torah.dump_import`)).rows;
  const wanted = Object.keys(handlers(() => null));
  const upToDate = wanted.every((w) => prev.some((p) => p.collection === w && p.status === 'done' && p.dump_etag === info.etag));
  if (upToDate && !opts.force) {
    log.info('volcado: ya está cargado (misma huella); nada que hacer. Usa --force para recargar.');
    return;
  }

  fs.mkdirSync(config.dump.dir, { recursive: true });
  const file = path.join(config.dump.dir, path.basename(new URL(url).pathname));
  const etagFile = `${file}.etag`;
  const cached = fs.existsSync(file) && fs.statSync(file).size === info.size &&
    fs.existsSync(etagFile) && fs.readFileSync(etagFile, 'utf8') === info.etag;
  if (cached) log.info(`volcado: se reutiliza ${file}`);
  else {
    // Si cambió la huella, se descarta lo descargado a medias de otra versión.
    if (fs.existsSync(`${file}.part`) && (!fs.existsSync(etagFile) || fs.readFileSync(etagFile, 'utf8') !== info.etag)) fs.rmSync(`${file}.part`);
    fs.writeFileSync(etagFile, info.etag ?? '');
    log.info(`volcado: descargando a ${file}`);
    await download(url, file, info.size);
  }

  const titles = new Set<string>((await pool.query(`SELECT title FROM torah.sefaria_book`)).rows.map((r) => r.title));
  const H = handlers(bookFinder(titles));
  const seen = new Set<string>();
  const ex = extract();
  const reading = pipeline(fs.createReadStream(file), zlib.createGunzip(), ex);

  log.info('volcado: recorriendo el archivo (las colecciones que no se usan se saltan)…');
  for await (const entry of ex) {
    const base = path.basename(entry.header.name);
    const m = base.match(/^(.+)\.bson(\.gz)?$/);
    const name = m?.[1];
    if (!name || !H[name] || !entry.header.name.includes('sefaria')) {
      entry.resume();
      await new Promise<void>((r) => entry.on('end', () => r()));
      continue;
    }
    seen.add(name);
    const source = (m![2] ? entry.pipe(zlib.createGunzip()) : entry) as unknown as AsyncIterable<Buffer>;
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`TRUNCATE ${H[name].tables.map((t) => `torah.${t}`).join(', ')}`);
      const n = await H[name].run(bsonDocs(source), c);
      await c.query(
        `INSERT INTO torah.dump_import (collection, status, rows_loaded, dump_etag, error, loaded_at) VALUES ($1,'done',$2,$3,NULL, now())
         ON CONFLICT (collection) DO UPDATE SET status = 'done', rows_loaded = EXCLUDED.rows_loaded, dump_etag = EXCLUDED.dump_etag,
           error = NULL, loaded_at = now()`,
        [name, n, info.etag],
      );
      await c.query('COMMIT');
      log.info(`  ${name}: ${n} documentos cargados`);
    } catch (e) {
      await c.query('ROLLBACK');
      // Hay que terminar de leer la entrada para poder seguir con las demás.
      entry.resume();
      await pool.query(
        `INSERT INTO torah.dump_import (collection, status, error, loaded_at) VALUES ($1,'failed',$2, now())
         ON CONFLICT (collection) DO UPDATE SET status = 'failed', error = EXCLUDED.error, loaded_at = now()`,
        [name, (e as Error).message.slice(0, 500)],
      );
      recordFailure(`sefaria:dump ${name}`, e);
    } finally {
      c.release();
    }
  }
  await reading;

  for (const w of wanted.filter((w) => !seen.has(w))) recordFailure(`sefaria:dump ${w}`, new Error('la colección no está en el volcado'));
  const failed = (await pool.query(`SELECT count(*)::int AS n FROM torah.dump_import WHERE status <> 'done'`)).rows[0].n;
  if (!failed && seen.size === wanted.length && !opts.keep) {
    fs.rmSync(file, { force: true });
    fs.rmSync(etagFile, { force: true });
    log.info('volcado: carga completa; se borró el archivo descargado (usa --keep para conservarlo)');
  }
}
