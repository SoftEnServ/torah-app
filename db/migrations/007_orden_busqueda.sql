-- =====================================================================
-- Migración 007 · Orden de los resultados de búsqueda
-- Aplicar UNA vez sobre una base existente (es rápida: solo reemplaza funciones):
--   docker compose exec -T db psql -U torah -d torah < db/migrations/007_orden_busqueda.sql
-- (Una base nueva ya la trae incluida en db/schema.sql.)
--
-- Antes los resultados salían por orden alfabético del libro (Abudarham antes que Génesis).
-- Ahora siguen el orden de la biblioteca: Tanaj (Torá, Profetas, Escritos), Mishná, Talmud, Midrash,
-- Halajá…; dentro de cada sección, los textos antes que sus comentarios; y los libros en su orden
-- (Génesis, Éxodo…). Se agregan los filtros category (sección) y skip (para paginar).
-- =====================================================================
BEGIN;
SET search_path TO torah, public;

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

DROP FUNCTION IF EXISTS search(text, text, text, boolean, integer);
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

COMMIT;
