-- =====================================================================
-- TORAH-APP · Esquema inicial PostgreSQL (objetivo: PostgreSQL 19)
-- Fuentes: Sefaria API (www.sefaria.org/api) y Hebcal API (www.hebcal.com)
--
-- Criterio de diseño:
--   1. Capa "raw": se guarda cada respuesta JSON tal cual (api_response),
--      así se puede reprocesar sin volver a llamar a las APIs.
--   2. Capa normalizada: tablas con columnas tipadas para lo que la app
--      consulta a diario (textos, parashot, calendario, zmanim).
--   3. Cada tabla normalizada conserva un "raw jsonb" con el objeto
--      original, para no perder campos que hoy no usamos.
-- =====================================================================

CREATE SCHEMA IF NOT EXISTS torah;
SET search_path TO torah, public;

-- ---------------------------------------------------------------------
-- 0. Capa raw: caché/auditoría de todas las llamadas a las APIs
-- ---------------------------------------------------------------------
CREATE TABLE api_response (
    id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    source        text        NOT NULL CHECK (source IN ('sefaria', 'hebcal')),
    endpoint      text        NOT NULL,          -- p.ej. 'v3/texts', 'calendars', 'hebcal', 'zmanim'
    url           text        NOT NULL,          -- URL completa llamada
    http_status   smallint    NOT NULL,
    body          jsonb,                         -- respuesta completa
    fetched_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX api_response_lookup ON api_response (source, endpoint, fetched_at DESC);
CREATE INDEX api_response_url    ON api_response (url);

-- =====================================================================
-- SEFARIA
-- =====================================================================

-- 1. Catálogo de libros  (GET /api/index  +  GET /api/v2/raw/index/{title})
CREATE TABLE sefaria_book (
    title             text PRIMARY KEY,          -- 'Genesis', 'Berakhot', 'Rashi on Genesis'
    he_title          text,
    categories        text[]      NOT NULL DEFAULT '{}',  -- de general a específico
    primary_category  text,                      -- 'Tanakh', 'Talmud', 'Commentary'...
    corpus            text,
    sort_order        integer,
    en_short_desc     text,
    he_short_desc     text,
    section_names     text[],                    -- ['Chapter','Verse']
    address_types     text[],                    -- ['Integer','Integer']
    text_depth        smallint,
    lengths           integer[],                 -- de schema.lengths / shape
    authors           jsonb,                     -- [{en,he,slug}]
    comp_date         jsonb,
    raw_index         jsonb,                     -- RawIndexJSON / schema completo
    he_section_names  text[],                    -- ['פרק','פסוק']
    schema_loaded_at  timestamptz,               -- cuándo se cargó la estructura (sefaria:structure)
    updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sefaria_book_categories ON sefaria_book USING gin (categories);

-- 2. Versiones/ediciones de cada libro  (versions[] de /api/v3/texts, /api/texts/versions)
CREATE TABLE sefaria_version (
    id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    book_title        text NOT NULL REFERENCES sefaria_book(title) ON UPDATE CASCADE,
    version_title     text NOT NULL,
    version_title_he  text,
    short_version_title text,
    language          text NOT NULL,             -- 'he' | 'en' (campo legado)
    actual_language   text,                      -- 'he','en','es','arc'...
    direction         text CHECK (direction IN ('ltr','rtl')),
    is_source         boolean,
    is_primary        boolean,
    license           text,                      -- ¡respetar licencia por versión!
    version_source    text,
    version_notes     text,
    priority          numeric,
    origin            text NOT NULL DEFAULT 'api',   -- 'api' (por capítulo) | 'export' (archivo completo)
    raw               jsonb,
    updated_at        timestamptz NOT NULL DEFAULT now(),
    UNIQUE (book_title, language, version_title)
);

-- 3. Texto por segmento (versículo / línea)  (versions[].text de /api/v3/texts/{tref})
--    Se guarda un registro por segmento para poder consultar rangos y aliyot.
CREATE TABLE sefaria_segment (
    version_id   bigint   NOT NULL REFERENCES sefaria_version(id) ON DELETE CASCADE,
    node         text     NOT NULL DEFAULT '',   -- sección con nombre en textos complejos ('Introduction'…); '' en textos simples
    ref          text     NOT NULL,              -- 'Genesis 1:1', 'Berakhot 2a:3'
    he_ref       text,
    address      integer[] NOT NULL,             -- [1,1] -> capítulo 1, versículo 1 (orden natural; en Talmud [3,1] = 2a:1)
    content      text,                           -- texto limpio
    PRIMARY KEY (version_id, node, address)
);
CREATE INDEX sefaria_segment_ref ON sefaria_segment (ref);

-- 3b. Control de la carga por sección desde la exportación (comando sefaria:bulk)
CREATE TABLE sefaria_import (
    title          text NOT NULL,
    language       text NOT NULL,                -- 'he' | 'en'
    section        text NOT NULL,                -- sección pedida, p.ej. 'Talmud/Bavli'
    categories     text[] NOT NULL,
    planned_version text,                        -- versión que eligió el plan
    version_title  text,                         -- versión realmente cargada (otra si la planificada venía vacía)
    json_url       text,
    status         text NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending','done','failed','missing')),
    segments       integer,
    bytes          bigint,
    attempts       integer NOT NULL DEFAULT 0,
    error          text,
    updated_at     timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (title, language)
);
CREATE INDEX sefaria_import_status ON sefaria_import (section, status);

-- 4. Conexiones entre textos: comentarios, midrash, etc.  (GET /api/links/{tref})
CREATE TABLE sefaria_link (
    id                text PRIMARY KEY,          -- _id de Sefaria
    anchor_ref        text NOT NULL,             -- ref consultado ('Genesis 1:1')
    ref               text NOT NULL,             -- ref conectado ('Rashi on Genesis 1:1:1')
    source_ref        text,
    source_he_ref     text,
    index_title       text,
    collective_title  jsonb,                     -- {en,he}
    category          text,                      -- 'Commentary','Midrash','Talmud'...
    link_type         text,                      -- campo 'type'
    comp_date         jsonb,
    commentary_num    numeric,
    raw               jsonb,
    updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sefaria_link_anchor   ON sefaria_link (anchor_ref);
CREATE INDEX sefaria_link_category ON sefaria_link (category);

-- 5. Maestro de parashot  (sembrado desde Sefaria /api/calendars/next-read y Hebcal leyning)
CREATE TABLE parasha (
    num          smallint PRIMARY KEY,           -- 1..54 (parshaNum de Hebcal)
    name_en      text NOT NULL UNIQUE,           -- 'Bereshit' (transliteración Hebcal)
    name_he      text,
    sefaria_name text,                           -- 'Bereshit' / 'Lech Lecha' (nombre en Sefaria)
    book         text,                           -- 'Genesis'
    full_ref     text,                           -- 'Genesis 1:1-6:8'
    aliyot       text[],                         -- de /api/sheets/{parasha}/get_aliyot
    description  jsonb                           -- {en,he}
);

-- 6. Calendario de estudio diario de Sefaria  (GET /api/calendars)
CREATE TABLE sefaria_calendar_item (
    id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    cal_date      date    NOT NULL,
    diaspora      boolean NOT NULL,
    custom        text    NOT NULL DEFAULT '',   -- ashkenazi | sephardi | edot hamizrach
    title_en      text    NOT NULL,              -- 'Parashat Hashavua', 'Daf Yomi', 'Haftarah'...
    title_he      text,
    display_en    text,
    display_he    text,
    ref           text,
    he_ref        text,
    url           text,
    category      text,
    sort_order    integer,
    aliyot        text[],                        -- extraDetails.aliyot (solo parashá)
    description   jsonb,
    raw           jsonb,
    UNIQUE (cal_date, diaspora, custom, title_en, ref)
);
CREATE INDEX sefaria_calendar_date ON sefaria_calendar_item (cal_date);

-- 7. Léxico  (GET /api/words/{word}) — opcional, caché de búsquedas
CREATE TABLE sefaria_lexicon_entry (
    id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    headword        text NOT NULL,
    parent_lexicon  text NOT NULL,               -- 'BDB Dictionary', 'Jastrow', 'Klein'...
    strong_number   text,
    content         jsonb,                       -- senses, morphology
    raw             jsonb,
    UNIQUE (parent_lexicon, headword, strong_number)
);

-- ---------------------------------------------------------------------
-- Conexiones y estructura (comandos sefaria:connections y sefaria:structure)
-- ---------------------------------------------------------------------
-- 8a. Conexiones de la exportación (links/linksN.csv): una fila por vínculo entre dos referencias.
--    start/end son posiciones comparables con sefaria_segment.address (2a = 3 en el Talmud);
--    NULL = el vínculo apunta al libro o sección completos, o la referencia no se pudo interpretar.
CREATE TABLE text_link (
    id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    source_file text   NOT NULL,                 -- 'links/links3.csv'
    link_type   text,                            -- commentary, quotation, reference, midrash, targum…
    ref1        text   NOT NULL,
    book1       text   NOT NULL,
    node1       text   NOT NULL DEFAULT '',
    start1      integer[],
    end1        integer[],
    category1   text,
    ref2        text   NOT NULL,
    book2       text   NOT NULL,
    node2       text   NOT NULL DEFAULT '',
    start2      integer[],
    end2        integer[],
    category2   text
);
CREATE INDEX text_link_side1 ON text_link (book1, node1, start1);
CREATE INDEX text_link_side2 ON text_link (book2, node2, start2);
CREATE INDEX text_link_file  ON text_link (source_file);

-- 8b. Control de la carga de conexiones: un registro por archivo CSV.
CREATE TABLE text_link_import (
    source_file  text PRIMARY KEY,
    status       text NOT NULL CHECK (status IN ('done','failed')),
    rows_read    integer,
    rows_kept    integer,                        -- según el filtro (por defecto: ambos libros cargados)
    rows_unparsed integer,                       -- referencias que no se pudieron convertir en posiciones
    only_loaded  boolean NOT NULL DEFAULT true,
    error        text,
    updated_at   timestamptz NOT NULL DEFAULT now()
);

-- 8c. Divisiones alternativas: parashot de la Torá, perakim del Talmud, etc.
CREATE TABLE sefaria_alt_section (
    book_title   text     NOT NULL,
    struct_name  text     NOT NULL,              -- 'Parasha', 'Chapters', …
    seq          integer  NOT NULL,              -- orden dentro de la estructura
    title_en     text,
    title_he     text,
    whole_ref    text,
    node         text     NOT NULL DEFAULT '',
    start_addr   integer[],
    end_addr     integer[],
    sub_refs     text[],                         -- p.ej. las aliyot de cada parashá
    raw          jsonb,
    PRIMARY KEY (book_title, struct_name, seq)
);
CREATE INDEX sefaria_alt_section_lookup ON sefaria_alt_section (book_title, node, start_addr);

-- 8d. ¿Está la posición addr dentro del rango [s, e]? Compara por prefijo, así un rango a nivel de
--    versículo ({1,1}) incluye sus comentarios ({1,1,1}, {1,1,2}…) y un capítulo ({1}) incluye sus
--    versículos. s NULL = el libro o sección completos.
CREATE OR REPLACE FUNCTION addr_in(addr integer[], s integer[], e integer[]) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT s IS NULL
      OR (addr[1:cardinality(s)] >= s AND addr[1:cardinality(e)] <= e)
$$;

-- =====================================================================
-- HEBCAL
-- =====================================================================

-- 8. Ubicaciones (objeto 'location' de /hebcal, /shabbat, /zmanim)
CREATE TABLE hebcal_location (
    geonameid    integer PRIMARY KEY,            -- p.ej. 3871336 = Santiago de Chile
    title        text,
    city         text,
    asciiname    text,
    tzid         text NOT NULL,                  -- 'America/Santiago'
    latitude     numeric(9,6),
    longitude    numeric(9,6),
    cc           char(2),
    country      text,
    admin1       text,
    is_israel    boolean NOT NULL DEFAULT false,
    candle_minutes smallint DEFAULT 18,          -- parámetro b
    havdalah_minutes smallint                    -- parámetro m (NULL = M=on, tzeit 8.5°)
);

-- 9. Eventos del calendario judío  (GET /hebcal y GET /shabbat → items[])
CREATE TABLE hebcal_event (
    id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    geonameid    integer REFERENCES hebcal_location(geonameid),  -- NULL si no depende de lugar
    is_israel    boolean NOT NULL DEFAULT false,
    event_date   date    NOT NULL,               -- parte fecha de 'date'
    event_time   timestamptz,                    -- solo para items con hora (velas, havdalá, ayunos)
    category     text    NOT NULL,               -- candles | havdalah | parashat | holiday | roshchodesh | omer | dafyomi | zmanim...
    subcat       text,                           -- major | minor | fast | modern | shabbat
    title        text    NOT NULL,               -- 'Candle lighting: 19:58'
    title_orig   text,                           -- título sin traducir (clave estable)
    hebrew       text,
    hdate        text,                           -- '15 Kislev 5787'
    memo         text,
    link         text,
    yomtov       boolean NOT NULL DEFAULT false,
    leyning      jsonb,                          -- {1..7, torah, haftarah, maftir, triennial}
    raw          jsonb
);
-- Evita duplicados al re-sincronizar (NULLS NOT DISTINCT: PG15+)
CREATE UNIQUE INDEX hebcal_event_uq
    ON hebcal_event (geonameid, is_israel, event_date, category, coalesce(title_orig, title))
    NULLS NOT DISTINCT;
CREATE INDEX hebcal_event_date ON hebcal_event (event_date);

-- 10. Conversión de fechas  (GET /converter?cfg=json&g2h=1)
CREATE TABLE hebcal_hebrew_date (
    gdate         date    NOT NULL,
    after_sunset  boolean NOT NULL DEFAULT false,
    hy            smallint NOT NULL,             -- 5787
    hm            text     NOT NULL,             -- 'Kislev'
    hd            smallint NOT NULL,
    hebrew        text,                          -- 'כ״ז בְּכִסְלֵו תשפ״ז'
    he_date_parts jsonb,                         -- {y,m,d}
    events        text[],
    PRIMARY KEY (gdate, after_sunset)
);
CREATE INDEX hebcal_hebrew_date_h ON hebcal_hebrew_date (hy, hm, hd);

-- 11. Zmanim (horarios halájicos)  (GET /zmanim?cfg=json)
--     Una fila por (lugar, fecha); los ~30 horarios en jsonb + columnas clave.
CREATE TABLE hebcal_zmanim (
    geonameid        integer NOT NULL REFERENCES hebcal_location(geonameid),
    zdate            date    NOT NULL,
    alot_hashachar   timestamptz,
    sunrise          timestamptz,
    sof_zman_shma    timestamptz,
    sof_zman_tfilla  timestamptz,
    chatzot          timestamptz,
    mincha_gedola    timestamptz,
    plag_hamincha    timestamptz,
    sunset           timestamptz,
    tzeit_85deg      timestamptz,
    times            jsonb   NOT NULL,           -- objeto 'times' completo
    PRIMARY KEY (geonameid, zdate)
);

-- 12. Lectura de la Torá  (GET /leyning?cfg=json)
CREATE TABLE hebcal_leyning (
    id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    read_date    date    NOT NULL,
    is_israel    boolean NOT NULL DEFAULT false,
    name_en      text    NOT NULL,               -- name.en
    name_he      text,                           -- name.he
    parsha_num   smallint REFERENCES parasha(num),
    summary      text,                           -- 'Genesis 1:1-6:8'
    fullkriyah   jsonb,                          -- {"1":{k,b,e,v},...,"M":{...}}
    weekday      jsonb,                          -- lunes/jueves
    haftara      text,
    triennial    jsonb,
    tri_year     smallint,
    raw          jsonb,
    UNIQUE (read_date, is_israel, name_en)
);

-- 13. Yahrzeit / cumpleaños hebreos  (POST /yahrzeit) — datos del usuario
CREATE TABLE user_anniversary (
    id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    person_name   text NOT NULL,
    kind          text NOT NULL CHECK (kind IN ('Yahrzeit','Birthday','Anniversary')),
    gdate         date NOT NULL,
    after_sunset  boolean NOT NULL DEFAULT false,
    created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE user_anniversary_occurrence (
    anniversary_id bigint NOT NULL REFERENCES user_anniversary(id) ON DELETE CASCADE,
    occ_date       date   NOT NULL,
    hdate          text,
    title          text,
    PRIMARY KEY (anniversary_id, occ_date)
);

-- =====================================================================
-- Vista de ejemplo: "qué pasa hoy" para una ciudad
-- =====================================================================
CREATE VIEW v_hoy AS
SELECT e.geonameid, e.event_date, e.event_time, e.category, e.title, e.hebrew, e.hdate
FROM hebcal_event e
WHERE e.event_date = current_date;

-- =====================================================================
-- Búsqueda sin niqud ni te'amim (igual que la migración 005)
-- =====================================================================
SET search_path TO torah, public;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Texto normalizado para buscar:
--   - quita niqud y te'amim (U+0591–U+05C7), geresh/gershayim y apóstrofos (ר״ת → רת);
--   - maqaf, paseq, sof pasuq, marcas {פ}/{ס} y puntuación → espacio;
--   - minúsculas (para el inglés) y espacios simples.
-- Sirve igual para el texto guardado y para lo que escribe el usuario.
CREATE OR REPLACE FUNCTION he_plain(t text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT btrim(regexp_replace(
           regexp_replace(
             regexp_replace(
               regexp_replace(
                 regexp_replace(lower(t), '[\u0591-\u05BD\u05BF-\u05C7]', '', 'g'),  -- niqud y te'amim (no el maqaf)
               '[\u05F3\u05F4''"’‘“”]', '', 'g'),                                     -- geresh, gershayim, comillas
             '\{[^}]*\}', ' ', 'g'),                                                  -- {פ} {ס}
           '[^0-9a-z\u00C0-\u024F\u05D0-\u05EA]+', ' ', 'g'),                          -- maqaf, paseq, puntuación → espacio
         '\s+', ' ', 'g'))
$$;

ALTER TABLE sefaria_segment
  ADD COLUMN IF NOT EXISTS content_plain text GENERATED ALWAYS AS (torah.he_plain(content)) STORED;

CREATE INDEX IF NOT EXISTS sefaria_segment_plain_trgm ON sefaria_segment USING gin (content_plain gin_trgm_ops);

-- Búsqueda lista para usar (ver consulta 23 de queries.sql)
-- Posición de un libro en la biblioteca, a partir de sus categorías.
CREATE OR REPLACE FUNCTION category_rank(cats text[]) RETURNS integer
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT coalesce(array_position(ARRAY['Tanakh','Mishnah','Talmud','Tosefta','Midrash','Halakhah','Liturgy',
                                       'Musar','Jewish Thought','Chasidut','Kabbalah','Responsa','Second Temple',
                                       'Reference'], cats[1]), 99) * 1000
       + CASE WHEN cats[1] = 'Tanakh'
              THEN coalesce(array_position(ARRAY['Torah','Prophets','Writings','Targum'], cats[2]), 9) * 10
              WHEN cats[1] = 'Talmud'
              THEN coalesce(array_position(ARRAY['Bavli','Yerushalmi'], cats[2]), 9) * 10
              ELSE 0 END
       -- los comentarios ("Rishonim on Tanakh", "Commentary"…) después de los textos de su sección
       + CASE WHEN EXISTS (SELECT 1 FROM unnest(cats[2:]) c WHERE c ~ '\mon\M|Commentary') THEN 5 ELSE 0 END
$$;

CREATE OR REPLACE FUNCTION search(q text, lang text DEFAULT NULL, book text DEFAULT NULL,
                                  whole_word boolean DEFAULT false, lim integer DEFAULT 50,
                                  category text DEFAULT NULL, skip integer DEFAULT 0)
RETURNS TABLE (ref text, language text, book_title text, content text)
LANGUAGE sql STABLE AS $$
  SELECT s.ref, v.language, v.book_title, s.content
  FROM torah.sefaria_segment s
  JOIN torah.sefaria_version v ON v.id = s.version_id
  LEFT JOIN torah.sefaria_book b ON b.title = v.book_title
  -- Primero el filtro que usa el índice (subcadena); la palabra completa se verifica después.
  WHERE torah.he_plain(q) <> ''
    AND s.content_plain LIKE '%' || replace(replace(torah.he_plain(q), '%', ''), '_', '') || '%'
    AND (NOT whole_word OR ' ' || s.content_plain || ' ' LIKE '% ' || replace(replace(torah.he_plain(q), '%', ''), '_', '') || ' %')
    AND (lang IS NULL OR v.language = lang)
    AND (book IS NULL OR v.book_title = book)
    AND (category IS NULL OR b.categories[1] = category)
  ORDER BY torah.category_rank(b.categories), b.sort_order NULLS LAST, v.book_title,
           s.node, s.address, v.language DESC
  LIMIT lim OFFSET skip
$$;

-- =====================================================================
-- Huellas para la actualización mensual (igual que la migración 006)
-- =====================================================================
ALTER TABLE sefaria_import   ADD COLUMN IF NOT EXISTS remote_etag text;
ALTER TABLE text_link_import ADD COLUMN IF NOT EXISTS remote_etag text;
ALTER TABLE sefaria_book     ADD COLUMN IF NOT EXISTS schema_etag text;

-- =====================================================================
-- Temas y diccionarios (igual que la migración 008)
-- =====================================================================
SET search_path TO torah, public;
-- ---------- Temas (colección topics) ----------
CREATE TABLE topic (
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
CREATE TABLE topic_link_type (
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
CREATE TABLE topic_relation (
    id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    from_topic        text NOT NULL,
    to_topic          text NOT NULL,
    link_type         text NOT NULL,                  -- p.ej. 'is-a': from_topic es un to_topic
    data_source       text,
    is_judgement_call boolean,
    ord               jsonb
);
CREATE INDEX topic_relation_from ON topic_relation (from_topic, link_type);
CREATE INDEX topic_relation_to   ON topic_relation (to_topic, link_type);

-- Textos de cada tema (topic_links con class = 'refTopic', sin hojas de estudio de usuarios)
CREATE TABLE topic_source (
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
CREATE INDEX topic_source_topic ON topic_source (topic);
CREATE INDEX topic_source_pos   ON topic_source (book, node, start_addr);

-- ---------- Diccionarios (colecciones lexicon, lexicon_entry, word_form) ----------
CREATE TABLE lexicon (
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

CREATE TABLE lexicon_entry (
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
CREATE INDEX lexicon_entry_hw    ON lexicon_entry (lexicon, headword);
CREATE INDEX lexicon_entry_plain ON lexicon_entry (headword_plain);

-- Formas flexionadas → entradas del diccionario (lo que permite buscar una palabra tal como aparece)
CREATE TABLE word_form (
    id           text PRIMARY KEY,
    form         text NOT NULL,
    form_plain   text GENERATED ALWAYS AS (torah.he_plain(form)) STORED,
    c_form       text,
    lookups      jsonb NOT NULL,                      -- [{headword, parent_lexicon}, …]
    refs         text[],
    language_code text
);
CREATE INDEX word_form_plain ON word_form (form_plain);

-- ---------- Control de la carga del volcado ----------
CREATE TABLE dump_import (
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

-- ---------- Etiquetado palabra por palabra del Tanaj (Open Scriptures Hebrew Bible, CC BY 4.0)
--            y glosas en contexto (STEPBible TAHOT, CC BY 4.0) ----------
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
    gloss_context text,                            -- glosa de esta aparición (STEPBible TAHOT): 'God' en Gn 1:1
    gloss_full   text,                             -- con prefijos y sufijos: 'and the darkness'
    dstrong      text,                             -- Strong desambiguado de STEPBible: 'H0430G'
    PRIMARY KEY (book, chapter, verse, position)
);
CREATE INDEX IF NOT EXISTS oshb_word_lemma  ON oshb_word (lemma);
CREATE INDEX IF NOT EXISTS oshb_word_strong ON oshb_word (strong);
CREATE INDEX IF NOT EXISTS oshb_word_plain  ON oshb_word (surface_plain);

-- Cuántas veces se tradujo cada lema con cada glosa (para la búsqueda inglés → hebreo)
CREATE TABLE IF NOT EXISTS oshb_gloss (
    lemma text    NOT NULL,
    gloss text    NOT NULL,                        -- en minúsculas
    n     integer NOT NULL,
    PRIMARY KEY (lemma, gloss)
);

CREATE TABLE IF NOT EXISTS oshb_import (
    source      text PRIMARY KEY,                  -- título del libro, o 'lexicon'
    rows_loaded integer,
    etag        text,
    loaded_at   timestamptz NOT NULL DEFAULT now()
);

-- Para unir con los diccionarios de Sefaria por número de Strong
CREATE INDEX IF NOT EXISTS lexicon_entry_strong
    ON lexicon_entry ((nullif(regexp_replace(strong_number, '\D', '', 'g'), '')::integer));

-- Ventana emergente de cada palabra de un versículo.
--   in_context: lo que significa aquí (TAHOT) · sense: la acepción general del lema (OSHB)
--   SELECT * FROM torah.word_tooltip('Genesis', 1, 1);
CREATE OR REPLACE FUNCTION word_tooltip(p_book text, p_chapter integer, p_verse integer)
RETURNS TABLE (
    "position" integer, word text, translit_en text, translit_es text, prefixes text, in_context text,
    headword text, sense text, meaning text, usage text, grammar text, strong text, ketiv text, sefaria jsonb
)
LANGUAGE sql STABLE AS $$
  SELECT w.position, w.surface, w.translit_en, w.translit_es,
         (SELECT string_agg(CASE p WHEN 'b' THEN 'in' WHEN 'c' THEN 'and' WHEN 'd' THEN 'the' WHEN 'k' THEN 'like'
                                     WHEN 'l' THEN 'to' WHEN 'm' THEN 'from' WHEN 's' THEN 'that'
                                     WHEN 'i' THEN '(question)' ELSE p END, ' + ')
            FROM unnest(w.prefixes) p),
         w.gloss_context,
         coalesce(l.headword, s.headword),
         coalesce(l.gloss, array_to_string(s.defs, ', ')),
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

-- Al revés: palabra en inglés → palabra hebrea vocalizada.
--   SELECT * FROM torah.en_to_he('evening');
--   match: 'context' (así se tradujo en el texto; glossed_as = cuántas veces), 'sense' (acepción del lema),
--          'meaning' (significado de Strong), 'usage' (traducciones de Strong)
CREATE OR REPLACE FUNCTION en_to_he(q text, lim integer DEFAULT 15)
RETURNS TABLE (
    headword text, translit_en text, translit_es text, sense text, strong text, match text,
    glossed_as bigint, occurrences bigint, example_ref text, example_word text, example_gloss text
)
LANGUAGE sql STABLE AS $$
  -- \m = inicio de palabra; sin \M al final, para que 'heaven' encuentre 'heavens' y 'create' 'created'.
  WITH p AS (SELECT lower(trim(q)) AS w, '\m' || regexp_replace(lower(trim(q)), '([^a-z0-9 ])', '\\\1', 'g') AS re),
  cand AS (
    SELECT g.lemma, 4 AS score, 'context' AS match, sum(g.n) AS ctx
      FROM torah.oshb_gloss g, p WHERE g.gloss ~ p.re GROUP BY g.lemma
    UNION ALL
    SELECT l.lemma, 3, 'sense', 0 FROM torah.oshb_lemma l, p WHERE lower(l.gloss) ~ p.re
    UNION ALL
    SELECT l.lemma, 2, 'meaning', 0 FROM torah.oshb_strong s JOIN torah.oshb_lemma l ON l.strong = s.strong, p
     WHERE lower(array_to_string(s.defs, ' | ')) ~ p.re
    UNION ALL
    SELECT l.lemma, 1, 'usage', 0 FROM torah.oshb_strong s JOIN torah.oshb_lemma l ON l.strong = s.strong, p
     WHERE regexp_replace(lower(s.usage), '(\w+)\(-(\w+)', '\1 \1\2', 'g') ~ p.re
  ),
  best AS (
    SELECT DISTINCT ON (lemma) lemma, score, match, ctx FROM cand ORDER BY lemma, score DESC
  ),
  counted AS (
    SELECT b.*, (SELECT count(*) FROM torah.oshb_word w WHERE w.lemma = b.lemma) AS n FROM best b
  )
  SELECT l.headword, l.translit_en, l.translit_es, l.gloss, 'H' || l.strong, c.match,
         nullif(c.ctx, 0), c.n,
         ex.book || ' ' || ex.chapter || ':' || ex.verse, ex.surface, ex.gloss_context
  FROM counted c
  JOIN torah.oshb_lemma l ON l.lemma = c.lemma
  LEFT JOIN LATERAL (
    -- de ejemplo, la primera vez que se tradujo así; si no, la primera aparición
    SELECT w.book, w.chapter, w.verse, w.surface, w.gloss_context FROM torah.oshb_word w, p
    WHERE w.lemma = c.lemma
    ORDER BY coalesce(c.match = 'context' AND lower(w.gloss_context) ~ p.re, false) DESC, w.book_order, w.chapter, w.verse, w.position
    LIMIT 1
  ) ex ON true
  WHERE c.n > 0
  -- primero lo que el texto tradujo así, por cuántas veces; luego el resto por la fuerza de la coincidencia
  ORDER BY c.score DESC, c.ctx DESC, ln(c.n + 1) DESC
  LIMIT lim
$$;
