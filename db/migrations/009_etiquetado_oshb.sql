-- =====================================================================
-- Migración 009 · Etiquetado palabra por palabra del Tanaj (Open Scriptures Hebrew Bible)
-- Requiere la migración 008 (lexicon_entry). Aplicar UNA vez sobre una base existente:
--   docker compose exec -T db psql -U torah -d torah < db/migrations/009_etiquetado_oshb.sql
-- (Una base nueva ya la trae incluida en db/schema.sql.)
--
-- Datos: OSHB, CC BY 4.0. Crédito a mostrar en la app: "Open Scriptures Hebrew Bible Project".
-- =====================================================================
BEGIN;
SET search_path TO torah, public;

-- Lemas aumentados ('1254 a' = בָּרָא "shape", '1254 b' = בָּרָא "be fat"), cada uno con su acepción breve
CREATE TABLE IF NOT EXISTS oshb_lemma (
    lemma        text PRIMARY KEY,                 -- número de Strong + letra de aumento: '1254 a', '7225'; 'l' = לְ
    strong       integer,                          -- NULL en las preposiciones y partículas de una letra
    aug          text,
    language     text,                             -- 'heb' | 'arc'
    headword     text,                             -- forma de diccionario, vocalizada
    xlit         text,                             -- transliteración académica de OSHB
    translit_en  text,                             -- transliteración sefaradí (ch/kh)
    translit_es  text,                             -- transliteración sefaradí (j)
    pos          text,
    gloss        text,                             -- acepción breve (BDB) de este lema
    bdb          text,
    twot         text,
    root         text
);
CREATE INDEX IF NOT EXISTS oshb_lemma_strong ON oshb_lemma (strong);

-- Diccionario de Strong (significados y usos en inglés)
CREATE TABLE IF NOT EXISTS oshb_strong (
    strong    integer PRIMARY KEY,                 -- 7225 (= H7225)
    headword  text,
    xlit      text,
    pron      text,
    pos       text,
    language  text,
    meaning   text,                                -- 'the first, in place, time, order or rank…'
    defs      text[],                              -- las palabras clave del significado: {first, firstfruit}
    usage     text,                                -- traducciones usadas: 'beginning, chief(-est), first…'
    source    text                                 -- etimología
);

-- Cada palabra del Tanaj, en orden
CREATE TABLE IF NOT EXISTS oshb_word (
    book         text     NOT NULL,                -- título en Sefaria: 'Genesis'
    book_order   smallint NOT NULL,                -- orden del Tanaj (1 = Genesis)
    chapter      integer  NOT NULL,
    verse        integer  NOT NULL,
    position     integer  NOT NULL,                -- 1 = primera palabra del versículo
    word_id      text,                             -- id de la palabra en OSHB
    surface      text     NOT NULL,                -- la palabra con niqud y teamim, como se lee (qere)
    surface_plain text GENERATED ALWAYS AS (torah.he_plain(surface)) STORED,
    morphemes    text[],                           -- {בְּ, רֵאשִׁ֖ית}: prefijos, palabra, sufijos
    lemma_raw    text,                             -- 'b/7225' tal como viene
    lemma        text,                             -- '7225' → oshb_lemma
    strong       integer,                          -- 7225 → oshb_strong, lexicon_entry (BDB Augmented Strong)
    prefixes     text[],                           -- {b}: b=en, c=y, d=el/la, k=como, l=a, m=de, s=que
    morph        text,                             -- 'HR/Ncfsa'
    morph_desc   text,                             -- 'preposition + noun feminine singular absolute'
    ketiv        text,                             -- si la palabra escrita (ketiv) difiere de la leída
    translit_en  text,
    translit_es  text,
    PRIMARY KEY (book, chapter, verse, position)
);
CREATE INDEX IF NOT EXISTS oshb_word_lemma  ON oshb_word (lemma);
CREATE INDEX IF NOT EXISTS oshb_word_strong ON oshb_word (strong);
CREATE INDEX IF NOT EXISTS oshb_word_plain  ON oshb_word (surface_plain);

CREATE TABLE IF NOT EXISTS oshb_import (
    source      text PRIMARY KEY,                  -- título del libro, o 'lexicon'
    rows_loaded integer,
    etag        text,
    loaded_at   timestamptz NOT NULL DEFAULT now()
);

-- Para unir con los diccionarios de Sefaria por número de Strong
CREATE INDEX IF NOT EXISTS lexicon_entry_strong
    ON lexicon_entry ((nullif(regexp_replace(strong_number, '\D', '', 'g'), '')::integer));

-- Ventana emergente de cada palabra de un versículo: pronunciación, significado en este contexto, gramática.
--   SELECT * FROM torah.word_tooltip('Genesis', 1, 1);
CREATE OR REPLACE FUNCTION word_tooltip(p_book text, p_chapter integer, p_verse integer)
RETURNS TABLE (
    "position" integer, word text, translit_en text, translit_es text, prefixes text,
    headword text, sense text, meaning text, usage text, grammar text, strong text, ketiv text, sefaria jsonb
)
LANGUAGE sql STABLE AS $$
  SELECT w.position, w.surface, w.translit_en, w.translit_es,
         (SELECT string_agg(CASE p WHEN 'b' THEN 'in' WHEN 'c' THEN 'and' WHEN 'd' THEN 'the' WHEN 'k' THEN 'like'
                                     WHEN 'l' THEN 'to' WHEN 'm' THEN 'from' WHEN 's' THEN 'that'
                                     WHEN 'i' THEN '(question)' ELSE p END, ' + ')
            FROM unnest(w.prefixes) p),
         coalesce(l.headword, s.headword),
         coalesce(l.gloss, array_to_string(s.defs, ', ')),       -- la acepción de este lema, no todas las de la raíz
         s.meaning, s.usage, w.morph_desc,
         'H' || w.strong, w.ketiv,
         (SELECT jsonb_agg(jsonb_build_object('lexicon', e.lexicon, 'headword', e.headword, 'content', e.content))
            FROM torah.lexicon_entry e
           WHERE e.lexicon = 'BDB Augmented Strong'
             AND nullif(regexp_replace(e.strong_number, '\D', '', 'g'), '')::integer = w.strong)
  FROM torah.oshb_word w
  LEFT JOIN torah.oshb_lemma  l ON l.lemma = w.lemma
  LEFT JOIN torah.oshb_strong s ON s.strong = w.strong
  WHERE w.book = p_book AND w.chapter = p_chapter AND w.verse = p_verse
  ORDER BY w.position
$$;

-- Traducción del versículo (la línea que acompaña a la ventana emergente)
--   SELECT * FROM torah.verse_text('Genesis', 1, 1);
CREATE OR REPLACE FUNCTION verse_text(p_book text, p_chapter integer, p_verse integer)
RETURNS TABLE (language text, version_title text, content text)
LANGUAGE sql STABLE AS $$
  SELECT coalesce(v.actual_language, v.language), v.version_title, s.content
  FROM torah.sefaria_version v
  JOIN torah.sefaria_segment s ON s.version_id = v.id AND s.node = '' AND s.address = ARRAY[p_chapter, p_verse]
  WHERE v.book_title = p_book
  ORDER BY v.language DESC, v.version_title
$$;

-- Al revés: palabra en inglés → palabra hebrea vocalizada, con cuántas veces aparece y un ejemplo.
--   SELECT * FROM torah.en_to_he('light');
--   match: 'sense' (es la acepción del lema), 'meaning' (está en el significado), 'usage' (se tradujo así alguna vez)
CREATE OR REPLACE FUNCTION en_to_he(q text, lim integer DEFAULT 15)
RETURNS TABLE (
    headword text, translit_en text, translit_es text, sense text, strong text, match text,
    occurrences bigint, example_ref text, example_word text
)
LANGUAGE sql STABLE AS $$
  -- \m = inicio de palabra; sin \M al final, para que 'heaven' encuentre 'heavens'.
  -- En usage, 'even(-ing, tide)' se expande a 'even evening' antes de buscar.
  WITH p AS (SELECT lower(trim(q)) AS w, '\m' || regexp_replace(lower(trim(q)), '([^a-z0-9 ])', '\\\1', 'g') AS re),
  cand AS (
    SELECT l.lemma, CASE WHEN lower(l.gloss) IN (p.w, p.w || 's', p.w || 'es') THEN 4 ELSE 3 END AS score, 'sense' AS match
      FROM torah.oshb_lemma l, p WHERE lower(l.gloss) ~ p.re
    UNION ALL
    SELECT l.lemma, 2, 'meaning' FROM torah.oshb_strong s JOIN torah.oshb_lemma l ON l.strong = s.strong, p
     WHERE lower(array_to_string(s.defs, ' | ')) ~ p.re
    UNION ALL
    SELECT l.lemma, 1, 'usage' FROM torah.oshb_strong s JOIN torah.oshb_lemma l ON l.strong = s.strong, p
     WHERE regexp_replace(lower(s.usage), '(\w+)\(-(\w+)', '\1 \1\2', 'g') ~ p.re
  ),
  best AS (
    SELECT DISTINCT ON (lemma) lemma, score, match FROM cand ORDER BY lemma, score DESC
  ),
  counted AS (
    SELECT b.*, (SELECT count(*) FROM torah.oshb_word w WHERE w.lemma = b.lemma) AS n FROM best b
  )
  SELECT l.headword, l.translit_en, l.translit_es, l.gloss, 'H' || l.strong, c.match, c.n,
         ex.book || ' ' || ex.chapter || ':' || ex.verse, ex.surface
  FROM counted c
  JOIN torah.oshb_lemma l ON l.lemma = c.lemma
  LEFT JOIN LATERAL (
    SELECT w.book, w.chapter, w.verse, w.surface FROM torah.oshb_word w
    WHERE w.lemma = c.lemma ORDER BY w.book_order, w.chapter, w.verse, w.position LIMIT 1
  ) ex ON true
  WHERE c.n > 0
  -- primero la mejor coincidencia; dentro de ella, la palabra más usada (con peso para que una
  -- coincidencia más débil pero muy frecuente no quede enterrada)
  ORDER BY c.score + ln(c.n + 1) / 3 DESC
  LIMIT lim
$$;

COMMIT;
