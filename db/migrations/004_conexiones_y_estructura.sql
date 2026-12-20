-- =====================================================================
-- Migración 004 · Conexiones entre textos y estructura de los libros
-- Aplicar UNA vez sobre una base existente:
--   docker compose exec -T db psql -U torah -d torah < db/migrations/004_conexiones_y_estructura.sql
-- (Una base nueva ya la trae incluida en db/schema.sql.)
-- =====================================================================
BEGIN;
SET search_path TO torah, public;

-- 1. Conexiones de la exportación (links/linksN.csv): una fila por vínculo entre dos referencias.
--    start/end son posiciones comparables con sefaria_segment.address (2a = 3 en el Talmud);
--    NULL = el vínculo apunta al libro o sección completos, o la referencia no se pudo interpretar.
CREATE TABLE IF NOT EXISTS text_link (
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
CREATE INDEX IF NOT EXISTS text_link_side1 ON text_link (book1, node1, start1);
CREATE INDEX IF NOT EXISTS text_link_side2 ON text_link (book2, node2, start2);
CREATE INDEX IF NOT EXISTS text_link_file  ON text_link (source_file);

-- 2. Control de la carga de conexiones: un registro por archivo CSV.
CREATE TABLE IF NOT EXISTS text_link_import (
    source_file  text PRIMARY KEY,
    status       text NOT NULL CHECK (status IN ('done','failed')),
    rows_read    integer,
    rows_kept    integer,                        -- según el filtro (por defecto: ambos libros cargados)
    rows_unparsed integer,                       -- referencias que no se pudieron convertir en posiciones
    only_loaded  boolean NOT NULL DEFAULT true,
    error        text,
    updated_at   timestamptz NOT NULL DEFAULT now()
);

-- 3. Estructura de cada libro (schemas/{título}.json): nombres en hebreo, divisiones y metadatos.
ALTER TABLE sefaria_book ADD COLUMN IF NOT EXISTS he_section_names text[];
ALTER TABLE sefaria_book ADD COLUMN IF NOT EXISTS schema_loaded_at timestamptz;

-- 4. Divisiones alternativas: parashot de la Torá, perakim del Talmud, etc.
CREATE TABLE IF NOT EXISTS sefaria_alt_section (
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
CREATE INDEX IF NOT EXISTS sefaria_alt_section_lookup ON sefaria_alt_section (book_title, node, start_addr);

-- 5. ¿Está la posición addr dentro del rango [s, e]? Compara por prefijo, así un rango a nivel de
--    versículo ({1,1}) incluye sus comentarios ({1,1,1}, {1,1,2}…) y un capítulo ({1}) incluye sus
--    versículos. s NULL = el libro o sección completos.
CREATE OR REPLACE FUNCTION addr_in(addr integer[], s integer[], e integer[]) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT s IS NULL
      OR (addr[1:cardinality(s)] >= s AND addr[1:cardinality(e)] <= e)
$$;

COMMIT;
