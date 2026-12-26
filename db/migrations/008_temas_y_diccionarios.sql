-- =====================================================================
-- Migración 008 · Temas y diccionarios (desde el volcado de la base de Sefaria)
-- Requiere la migración 005 (torah.he_plain). Aplicar UNA vez sobre una base existente:
--   docker compose exec -T db psql -U torah -d torah < db/migrations/008_temas_y_diccionarios.sql
-- (Una base nueva ya la trae incluida en db/schema.sql.)
-- =====================================================================
BEGIN;
SET search_path TO torah, public;

-- ---------- Temas (colección topics) ----------
CREATE TABLE IF NOT EXISTS topic (
    slug                 text PRIMARY KEY,            -- 'shabbat', 'abraham', 'teshuvah'
    title_en             text,
    title_he             text,
    titles               jsonb,                       -- todos los títulos y alias
    subclass             text,                        -- 'person', 'author' o NULL
    description_en       text,
    description_he       text,
    category_description jsonb,
    display_order        integer,
    num_sources          integer,                     -- cuántos textos tiene vinculados
    should_display       boolean,
    is_top_level         boolean,                     -- categoría principal del índice de temas
    image                jsonb,
    properties           jsonb,
    raw                  jsonb
);

-- Tipos de relación entre temas (is-a, related-to, possibility-for…)
CREATE TABLE IF NOT EXISTS topic_link_type (
    slug               text PRIMARY KEY,
    inverse_slug       text,
    display_en         text,
    display_he         text,
    inverse_display_en text,
    inverse_display_he text,
    should_display     boolean,
    raw                jsonb
);

-- Relaciones entre temas (topic_links con class = 'intraTopic')
CREATE TABLE IF NOT EXISTS topic_relation (
    id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    from_topic        text NOT NULL,
    to_topic          text NOT NULL,
    link_type         text NOT NULL,                  -- p.ej. 'is-a': from_topic es un to_topic
    data_source       text,
    is_judgement_call boolean,
    ord               jsonb
);
CREATE INDEX IF NOT EXISTS topic_relation_from ON topic_relation (from_topic, link_type);
CREATE INDEX IF NOT EXISTS topic_relation_to   ON topic_relation (to_topic, link_type);

-- Textos de cada tema (topic_links con class = 'refTopic', sin hojas de estudio de usuarios)
CREATE TABLE IF NOT EXISTS topic_source (
    id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    topic       text NOT NULL,
    ref         text NOT NULL,
    book        text,                                 -- NULL si el libro no está en el catálogo
    node        text NOT NULL DEFAULT '',
    start_addr  integer[],
    end_addr    integer[],
    link_type   text,                                 -- 'about', 'popular-writing-of'…
    data_source text,
    title_en    text,                                 -- título y pregunta de estudio curados (si los hay)
    title_he    text,
    prompt_en   text,
    prompt_he   text,
    ord         jsonb,                                -- datos de orden (curatedPrimacy, pr, tfidf…)
    raw         jsonb
);
CREATE INDEX IF NOT EXISTS topic_source_topic ON topic_source (topic);
CREATE INDEX IF NOT EXISTS topic_source_pos   ON topic_source (book, node, start_addr);

-- ---------- Diccionarios (colecciones lexicon, lexicon_entry, word_form) ----------
CREATE TABLE IF NOT EXISTS lexicon (
    name            text PRIMARY KEY,                 -- 'Jastrow Dictionary', 'BDB Dictionary'…
    title           text,
    language        text,
    to_language     text,
    source          text,
    source_url      text,
    attribution     text,                             -- crédito a mostrar
    attribution_url text,
    raw             jsonb
);

CREATE TABLE IF NOT EXISTS lexicon_entry (
    id             text PRIMARY KEY,                  -- _id del volcado
    lexicon        text NOT NULL,
    headword       text NOT NULL,
    headword_plain text GENERATED ALWAYS AS (torah.he_plain(headword)) STORED,
    alt_headwords  text[],
    rid            text,
    strong_number  text,
    language_code  text,
    transliteration text,
    content        jsonb,                             -- acepciones, morfología… (estructura propia de cada diccionario)
    raw            jsonb
);
CREATE INDEX IF NOT EXISTS lexicon_entry_hw    ON lexicon_entry (lexicon, headword);
CREATE INDEX IF NOT EXISTS lexicon_entry_plain ON lexicon_entry (headword_plain);

-- Formas flexionadas → entradas del diccionario (lo que permite buscar una palabra tal como aparece)
CREATE TABLE IF NOT EXISTS word_form (
    id           text PRIMARY KEY,
    form         text NOT NULL,
    form_plain   text GENERATED ALWAYS AS (torah.he_plain(form)) STORED,
    c_form       text,
    lookups      jsonb NOT NULL,                      -- [{headword, parent_lexicon}, …]
    refs         text[],
    language_code text
);
CREATE INDEX IF NOT EXISTS word_form_plain ON word_form (form_plain);

-- ---------- Control de la carga del volcado ----------
CREATE TABLE IF NOT EXISTS dump_import (
    collection  text PRIMARY KEY,
    status      text NOT NULL CHECK (status IN ('done','failed')),
    rows_loaded integer,
    dump_etag   text,                                 -- huella del volcado del que se cargó
    error       text,
    loaded_at   timestamptz NOT NULL DEFAULT now()
);

-- Entradas de diccionario para una palabra tal como aparece en el texto (con o sin niqud).
--   SELECT * FROM torah.lookup_word('וַיֹּאמֶר');
CREATE OR REPLACE FUNCTION lookup_word(w text)
RETURNS TABLE (lexicon text, headword text, content jsonb, via text)
LANGUAGE sql STABLE AS $$
  WITH f AS (
    SELECT DISTINCT l->>'parent_lexicon' AS lexicon, l->>'headword' AS headword
    FROM torah.word_form wf, jsonb_array_elements(wf.lookups) l
    WHERE wf.form_plain = torah.he_plain(w)
  )
  SELECT e.lexicon, e.headword, e.content, 'forma' FROM f
  JOIN torah.lexicon_entry e ON e.lexicon = f.lexicon AND e.headword = f.headword
  UNION
  SELECT e.lexicon, e.headword, e.content, 'entrada' FROM torah.lexicon_entry e
  WHERE e.headword_plain = torah.he_plain(w)
$$;

COMMIT;
