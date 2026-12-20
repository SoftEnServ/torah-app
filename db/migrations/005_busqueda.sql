-- =====================================================================
-- Migración 005 · Búsqueda sin niqud ni te'amim
-- Aplicar UNA vez sobre una base existente (tarda varios minutos: recalcula ~2 millones de segmentos
-- y construye el índice; mientras corre, sefaria_segment queda bloqueada para escritura):
--   docker compose exec -T db psql -U torah -d torah < db/migrations/005_busqueda.sql
-- (Una base nueva ya la trae incluida en db/schema.sql.)
-- =====================================================================
BEGIN;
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

-- Búsqueda lista para usar:
--   SELECT * FROM torah.search('בראשית ברא');                       -- en todo
--   SELECT * FROM torah.search('אור', lang => 'he', whole_word => true);
--   SELECT * FROM torah.search('light', book => 'Genesis');
CREATE OR REPLACE FUNCTION search(q text, lang text DEFAULT NULL, book text DEFAULT NULL,
                                  whole_word boolean DEFAULT false, lim integer DEFAULT 50)
RETURNS TABLE (ref text, language text, book_title text, content text)
LANGUAGE sql STABLE AS $$
  SELECT s.ref, v.language, v.book_title, s.content
  FROM torah.sefaria_segment s
  JOIN torah.sefaria_version v ON v.id = s.version_id
  -- Primero el filtro que usa el índice (subcadena); la palabra completa se verifica después.
  WHERE torah.he_plain(q) <> ''
    AND s.content_plain LIKE '%' || replace(replace(torah.he_plain(q), '%', ''), '_', '') || '%'
    AND (NOT whole_word OR ' ' || s.content_plain || ' ' LIKE '% ' || replace(replace(torah.he_plain(q), '%', ''), '_', '') || ' %')
    AND (lang IS NULL OR v.language = lang)
    AND (book IS NULL OR v.book_title = book)
  ORDER BY v.book_title, s.node, s.address, v.language DESC
  LIMIT lim
$$;

COMMIT;
