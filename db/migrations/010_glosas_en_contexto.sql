-- =====================================================================
-- Migración 010 · Glosa de cada palabra en su contexto (STEPBible TAHOT)
-- Requiere la 009. Aplicar UNA vez sobre una base existente:
--   docker compose exec -T db psql -U torah -d torah -v ON_ERROR_STOP=1 < db/migrations/010_glosas_en_contexto.sql
-- y después recargar:  docker compose run --rm ingest oshb --force
--
-- Datos: STEPBible TAHOT, CC BY 4.0. Crédito a mostrar en la app: "Tyndale House, Cambridge / STEPBible.org",
-- con enlace a https://STEPBible.github.io/STEPBible-Data
-- =====================================================================
BEGIN;
SET search_path TO torah, public;

ALTER TABLE oshb_word
    ADD COLUMN IF NOT EXISTS gloss_context text,   -- la glosa de esta aparición: 'God' en Gn 1:1, 'evening' en Gn 1:5
    ADD COLUMN IF NOT EXISTS gloss_full    text,   -- con prefijos y sufijos: 'and the darkness'
    ADD COLUMN IF NOT EXISTS dstrong       text;   -- Strong desambiguado de STEPBible: 'H0430G'

-- Cuántas veces se tradujo cada lema con cada glosa (para la búsqueda inglés → hebreo)
CREATE TABLE IF NOT EXISTS oshb_gloss (
    lemma text    NOT NULL,
    gloss text    NOT NULL,                        -- en minúsculas
    n     integer NOT NULL,
    PRIMARY KEY (lemma, gloss)
);

-- Cambian las columnas que devuelve: hay que borrarla antes de crearla de nuevo
DROP FUNCTION IF EXISTS word_tooltip(text, integer, integer);

-- Ventana emergente de cada palabra de un versículo.
--   in_context: lo que significa aquí (TAHOT) · sense: la acepción general del lema (OSHB)
--   SELECT * FROM torah.word_tooltip('Genesis', 1, 1);
CREATE FUNCTION word_tooltip(p_book text, p_chapter integer, p_verse integer)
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

DROP FUNCTION IF EXISTS en_to_he(text, integer);

-- Al revés: palabra en inglés → palabra hebrea vocalizada.
--   SELECT * FROM torah.en_to_he('evening');
--   match: 'context' (así se tradujo en el texto; glossed_as = cuántas veces), 'sense' (acepción del lema),
--          'meaning' (significado de Strong), 'usage' (traducciones de Strong)
CREATE FUNCTION en_to_he(q text, lim integer DEFAULT 15)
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

COMMIT;
