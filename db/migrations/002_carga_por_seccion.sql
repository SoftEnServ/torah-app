-- =====================================================================
-- Migración 002 · Carga por sección desde la exportación de Sefaria
-- Aplicar UNA vez sobre una base existente:
--   docker compose exec -T db psql -U torah -d torah < db/migrations/002_carga_por_seccion.sql
-- (Una base nueva ya la trae incluida en db/schema.sql.)
-- =====================================================================
BEGIN;
SET search_path TO torah, public;

-- 1. Segmentos de textos con secciones con nombre (Introducción, Hiljot…).
--    '' = texto simple (Torá, Mishná, Talmud). Las filas existentes quedan con ''.
ALTER TABLE sefaria_segment ADD COLUMN IF NOT EXISTS node text NOT NULL DEFAULT '';
ALTER TABLE sefaria_segment DROP CONSTRAINT IF EXISTS sefaria_segment_pkey;
ALTER TABLE sefaria_segment ADD PRIMARY KEY (version_id, node, address);

-- 2. Origen de cada versión: 'api' (descarga por capítulo) o 'export' (archivo completo).
ALTER TABLE sefaria_version ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'api';

-- 3. Control de la carga por sección: un registro por libro e idioma.
CREATE TABLE IF NOT EXISTS sefaria_import (
    title          text NOT NULL,
    language       text NOT NULL,                -- 'he' | 'en'
    section        text NOT NULL,                -- sección pedida, p.ej. 'Talmud/Bavli'
    categories     text[] NOT NULL,
    version_title  text,                         -- versión elegida (NULL si no hay en ese idioma)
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
CREATE INDEX IF NOT EXISTS sefaria_import_status ON sefaria_import (section, status);

COMMIT;
