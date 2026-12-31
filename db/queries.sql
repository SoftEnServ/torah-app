-- =====================================================================
-- TORAH-APP · Consultas para revisar los datos ingestados
-- Uso:  npm run db:psql   y luego pegar la consulta, o  \i db/queries.sql
-- =====================================================================
SET search_path TO torah, public;

-- 1. ¿Cuánto hay en cada tabla?
SELECT 'sefaria_book' AS tabla, count(*) FROM sefaria_book
UNION ALL SELECT 'sefaria_version', count(*) FROM sefaria_version
UNION ALL SELECT 'sefaria_segment', count(*) FROM sefaria_segment
UNION ALL SELECT 'sefaria_link', count(*) FROM sefaria_link
UNION ALL SELECT 'sefaria_calendar_item', count(*) FROM sefaria_calendar_item
UNION ALL SELECT 'parasha', count(*) FROM parasha
UNION ALL SELECT 'hebcal_event', count(*) FROM hebcal_event
UNION ALL SELECT 'hebcal_hebrew_date', count(*) FROM hebcal_hebrew_date
UNION ALL SELECT 'hebcal_zmanim', count(*) FROM hebcal_zmanim
UNION ALL SELECT 'hebcal_leyning', count(*) FROM hebcal_leyning
UNION ALL SELECT 'api_response', count(*) FROM api_response;

-- 2. Versiones descargadas por libro, con su licencia
SELECT book_title, actual_language, version_title, license, count(s.*) AS segmentos
FROM sefaria_version v LEFT JOIN sefaria_segment s ON s.version_id = v.id
GROUP BY v.id ORDER BY book_title, actual_language;

-- 3. Génesis 1:1-5 en paralelo (hebreo / traducciones)
SELECT s.address[2] AS versiculo, v.actual_language AS idioma, s.content
FROM sefaria_segment s JOIN sefaria_version v ON v.id = s.version_id
WHERE v.book_title = 'Genesis' AND s.address[1] = 1 AND s.address[2] BETWEEN 1 AND 5
ORDER BY s.address, v.is_source DESC NULLS LAST, v.actual_language;

-- 4. Hoy: fecha hebrea, eventos y zmanim principales de la ciudad
SELECT d.gdate, d.hebrew, d.hd || ' ' || d.hm || ' ' || d.hy AS fecha_hebrea, d.events
FROM hebcal_hebrew_date d WHERE d.gdate = current_date;

SELECT to_char(sunrise AT TIME ZONE l.tzid, 'HH24:MI') AS amanecer,
       to_char(sof_zman_shma AT TIME ZONE l.tzid, 'HH24:MI') AS sof_zman_shma,
       to_char(chatzot AT TIME ZONE l.tzid, 'HH24:MI') AS jatzot,
       to_char(sunset AT TIME ZONE l.tzid, 'HH24:MI') AS puesta_sol,
       to_char(tzeit_85deg AT TIME ZONE l.tzid, 'HH24:MI') AS tzeit
FROM hebcal_zmanim z JOIN hebcal_location l USING (geonameid)
WHERE z.zdate = current_date;

-- 5. Próximo Shabat: velas, parashá y havdalá
SELECT e.event_date, e.category,
       coalesce(to_char(e.event_time AT TIME ZONE l.tzid, 'HH24:MI'), '') AS hora,
       e.title, e.hebrew
FROM hebcal_event e JOIN hebcal_location l USING (geonameid)
WHERE e.event_date BETWEEN current_date AND current_date + 7
  AND e.category IN ('candles', 'parashat', 'havdalah')
ORDER BY e.event_date, e.event_time NULLS LAST;

-- 6. Fiestas mayores de los próximos 12 meses
SELECT event_date, title, hebrew, hdate, yomtov
FROM hebcal_event
WHERE category = 'holiday' AND subcat = 'major' AND event_date >= current_date
ORDER BY event_date;

-- 7. Lectura de Torá del próximo Shabat, aliyá por aliyá
SELECT r.read_date, r.name_en, r.name_he, a.key AS aliya,
       a.value->>'k' || ' ' || (a.value->>'b') || '-' || (a.value->>'e') AS pasaje,
       a.value->>'v' AS versiculos, r.haftara
FROM hebcal_leyning r, jsonb_each(r.fullkriyah) a
WHERE r.read_date = (SELECT min(read_date) FROM hebcal_leyning
                     WHERE read_date >= current_date AND extract(dow FROM read_date) = 6)
ORDER BY CASE a.key WHEN 'M' THEN 99 ELSE a.key::int END;

-- 8. Las 54 parashot
SELECT num, name_en, name_he, book, full_ref FROM parasha ORDER BY num;

-- 9. Estudio diario de Sefaria para hoy
SELECT title_en, display_en, display_he, ref, category
FROM sefaria_calendar_item WHERE cal_date = current_date ORDER BY sort_order;

-- 10. Texto de la primera aliyá de la parashá de la semana (cruza Hebcal + Sefaria)
--     Toma los versículos de Génesis..Deuteronomio que caen dentro de la aliyá 1.
WITH ley AS (
  SELECT r.fullkriyah->'1' AS a FROM hebcal_leyning r
  WHERE r.read_date >= current_date AND extract(dow FROM r.read_date) = 6 AND r.fullkriyah ? '1'
  ORDER BY r.read_date LIMIT 1
), rango AS (
  SELECT a->>'k' AS libro,
         string_to_array(a->>'b', ':')::int[] AS desde,
         string_to_array(a->>'e', ':')::int[] AS hasta
  FROM ley
)
SELECT s.ref, v.actual_language, s.content
FROM rango r
JOIN sefaria_version v ON v.book_title = r.libro
JOIN sefaria_segment s ON s.version_id = v.id
WHERE s.address >= r.desde AND s.address <= r.hasta
ORDER BY s.address, v.is_source DESC NULLS LAST;

-- 11. Últimas llamadas a la API (y errores)
SELECT fetched_at, endpoint, http_status, left(url, 90) AS url
FROM api_response ORDER BY id DESC LIMIT 20;

-- 12. Capítulos de la Torá que faltan por versión (si alguno falló en la ingesta)
--     Compara los capítulos esperados (shape) con los que tienen texto guardado.
WITH esperado(libro, capitulos) AS (
  VALUES ('Genesis', 50), ('Exodus', 40), ('Leviticus', 27), ('Numbers', 36), ('Deuteronomy', 34)
)
SELECT v.book_title, v.actual_language, v.version_title, array_agg(c ORDER BY c) AS capitulos_faltantes
FROM esperado e
JOIN sefaria_version v ON v.book_title = e.libro
CROSS JOIN LATERAL generate_series(1, e.capitulos) AS c
WHERE NOT EXISTS (SELECT 1 FROM sefaria_segment s WHERE s.version_id = v.id AND s.address[1] = c)
GROUP BY v.id
ORDER BY v.book_title, v.actual_language;

-- 13. Días sin calendario de Sefaria entre el primero y el último cargado
SELECT d::date AS dia_faltante
FROM generate_series((SELECT min(cal_date) FROM sefaria_calendar_item),
                     (SELECT max(cal_date) FROM sefaria_calendar_item), interval '1 day') AS d
WHERE NOT EXISTS (SELECT 1 FROM sefaria_calendar_item i WHERE i.cal_date = d::date)
ORDER BY 1;

-- 14. Avance de la carga por sección (sefaria:bulk)
SELECT section, language, status, count(*) AS libros, sum(segments) AS segmentos,
       pg_size_pretty(sum(bytes)) AS descargado
FROM sefaria_import GROUP BY 1, 2, 3 ORDER BY 1, 2, 3;

-- 15. Libros que fallaron o no tienen versión en un idioma
SELECT section, title, language, status, attempts, left(error, 80) AS error
FROM sefaria_import WHERE status <> 'done' ORDER BY section, title, language;

-- 16. Un daf del Talmud Bavli en paralelo (arameo / inglés)
SELECT s.ref, v.language, s.content
FROM sefaria_segment s JOIN sefaria_version v ON v.id = s.version_id
WHERE v.book_title = 'Berakhot' AND s.address[1] = 3     -- 3 = 2a, 4 = 2b, 5 = 3a…
ORDER BY s.address, v.language DESC
LIMIT 20;

-- 17. Una mishná en paralelo (hebreo / inglés)
SELECT s.ref, v.language, s.content
FROM sefaria_segment s JOIN sefaria_version v ON v.id = s.version_id
WHERE v.book_title = 'Mishnah Berakhot' AND s.address[1] = 1
ORDER BY s.address, v.language DESC;

-- 18. Conexiones de un versículo (en ambos sentidos), agrupadas por tipo y libro
--     torah.addr_in compara por prefijo: incluye conexiones a todo el capítulo o a un rango.
WITH v(libro, pos) AS (VALUES ('Genesis', '{1,1}'::int[]))
SELECT l.link_type, otro_libro, count(*) AS conexiones
FROM v, LATERAL (
  SELECT link_type, book2 AS otro_libro FROM text_link
   WHERE book1 = v.libro AND node1 = '' AND addr_in(v.pos, start1, end1)
  UNION ALL
  SELECT link_type, book1 FROM text_link
   WHERE book2 = v.libro AND node2 = '' AND addr_in(v.pos, start2, end2)
) l
GROUP BY 1, 2 ORDER BY 3 DESC;

-- 19. Comentarios de un versículo con su texto (p.ej. Rashí, Ramban… sobre Génesis 1:1)
WITH v(libro, pos) AS (VALUES ('Genesis', '{1,1}'::int[])),
c AS (
  SELECT book2 AS libro, node2 AS node, start2 AS s, end2 AS e FROM text_link, v
   WHERE link_type = 'commentary' AND book1 = v.libro AND node1 = '' AND addr_in(v.pos, start1, end1)
  UNION
  SELECT book1, node1, start1, end1 FROM text_link, v
   WHERE link_type = 'commentary' AND book2 = v.libro AND node2 = '' AND addr_in(v.pos, start2, end2)
)
SELECT ref, language, texto FROM (
  -- DISTINCT: un mismo comentario puede estar enlazado varias veces (al versículo y al capítulo)
  SELECT DISTINCT c.libro, s.address, s.ref, sv.language, left(s.content, 120) AS texto
  FROM c
  JOIN sefaria_version sv ON sv.book_title = c.libro
  JOIN sefaria_segment s ON s.version_id = sv.id AND s.node = c.node AND addr_in(s.address, c.s, c.e)
) t
ORDER BY libro, address, language DESC;

-- 20. Parashot de un libro con sus aliyot
SELECT seq, title_en, title_he, whole_ref, sub_refs AS aliyot
FROM sefaria_alt_section WHERE book_title = 'Genesis' AND struct_name = 'Parasha' ORDER BY seq;

-- 21. ¿En qué parashá / perek está una posición?
SELECT book_title, struct_name, title_en, title_he, whole_ref
FROM sefaria_alt_section
WHERE (book_title, node) = ('Berakhot', '') AND addr_in('{10,5}', start_addr, end_addr);   -- 10 = 5b

-- 22. Avance de la carga de conexiones y de estructura
SELECT source_file, status, rows_read, rows_kept, rows_unparsed, left(error, 60) AS error
FROM text_link_import ORDER BY length(source_file), source_file;
SELECT count(*) FILTER (WHERE schema_loaded_at IS NOT NULL) AS con_estructura,
       count(*) FILTER (WHERE schema_loaded_at IS NULL)     AS sin_estructura
FROM sefaria_book b WHERE EXISTS (SELECT 1 FROM sefaria_version v WHERE v.book_title = b.title);

-- 23. Búsqueda sin niqud ni te'amim (migración 005)
--     La consulta puede escribirse con o sin vocales; el maqaf cuenta como espacio.
SELECT * FROM search('בראשית ברא');                               -- en todo
SELECT * FROM search('אור', lang => 'he', whole_word => true);    -- palabra completa (no trae לאור)
SELECT * FROM search('light', book => 'Genesis', lim => 10);      -- en un libro, en inglés
SELECT * FROM search('שמע ישראל', category => 'Tanakh');          -- solo en una sección
SELECT * FROM search('שמע ישראל', lim => 20, skip => 20);         -- segunda página de 20
SELECT he_plain('וַֽיְהִי־עֶ֥רֶב');                                -- ver cómo queda un texto normalizado

-- 24. Estado de las huellas para la actualización mensual (migración 006)
SELECT 'textos' AS que, count(*) FILTER (WHERE remote_etag IS NOT NULL) AS con_huella, count(*) AS total
FROM sefaria_import WHERE status = 'done'
UNION ALL
SELECT 'estructura', count(*) FILTER (WHERE schema_etag IS NOT NULL), count(*) FROM sefaria_book WHERE schema_loaded_at IS NOT NULL
UNION ALL
SELECT 'conexiones', count(*) FILTER (WHERE remote_etag IS NOT NULL), count(*) FROM text_link_import WHERE status = 'done';

-- 25. Temas de un versículo (p.ej. Génesis 2:2 → Shabbat)
SELECT t.slug, t.title_en, t.title_he, s.ref, s.title_en AS titulo_curado
FROM topic_source s JOIN topic t ON t.slug = s.topic
WHERE s.book = 'Genesis' AND s.node = '' AND addr_in('{2,2}', s.start_addr, s.end_addr)
ORDER BY t.num_sources DESC NULLS LAST;

-- 26. Textos de un tema, primero los curados por Sefaria, con su texto en hebreo e inglés
SELECT s.ref, s.title_en, s.prompt_en, v.language, left(seg.content, 100) AS texto
FROM topic_source s
JOIN sefaria_version v ON v.book_title = s.book
JOIN sefaria_segment seg ON seg.version_id = v.id AND seg.node = s.node AND addr_in(seg.address, s.start_addr, s.end_addr)
WHERE s.topic = 'shabbat'
ORDER BY coalesce((s.ord -> 'curatedPrimacy' ->> 'en')::numeric, 0) DESC, (s.ord ->> 'pr')::numeric DESC NULLS LAST,
         s.id, seg.address, v.language DESC
LIMIT 40;

-- 27. Temas principales (índice de temas) y sus subtemas
SELECT p.title_en AS categoria, c.title_en AS tema, c.num_sources
FROM topic p
JOIN topic_relation r ON r.to_topic = p.slug AND r.link_type = 'displays-under'
JOIN topic c ON c.slug = r.from_topic
WHERE p.is_top_level
ORDER BY p.display_order, c.num_sources DESC NULLS LAST
LIMIT 50;

-- 28. Diccionario: una palabra tal como aparece en el texto, con o sin niqud
SELECT lexicon, headword, via, jsonb_pretty(content) FROM lookup_word('וַיֹּאמֶר');

-- 29. Diccionarios cargados, con su atribución (mostrarla en la app) y cantidad de entradas
SELECT l.name, l.attribution, l.source_url, count(e.*) AS entradas
FROM lexicon l LEFT JOIN lexicon_entry e ON e.lexicon = l.name
GROUP BY l.name ORDER BY entradas DESC;

-- 30. Estado de la carga del volcado
SELECT collection, status, rows_loaded, loaded_at, left(error, 60) AS error FROM dump_import ORDER BY collection;

-- 31. Ventana emergente de cada palabra de un versículo (OSHB + TAHOT):
--     pronunciación sefaradí (en/es), prefijos, significado aquí (in_context), forma de diccionario,
--     acepción general, gramática; la columna sefaria trae la entrada de BDB
SELECT position, word, translit_en, translit_es, prefixes, in_context, headword, sense, grammar, strong
FROM torah.word_tooltip('Genesis', 1, 1);

-- 32. La traducción del mismo versículo (la línea que acompaña a la ventana)
SELECT * FROM torah.verse_text('Genesis', 1, 1);

-- 33. Al revés: palabra en inglés → hebreo vocalizado; glossed_as = cuántas veces el texto la traduce así
SELECT headword, translit_en, translit_es, match, glossed_as, occurrences, example_ref, example_word, example_gloss
FROM torah.en_to_he('evening');

-- 34. Estado de la carga del etiquetado OSHB
SELECT source, rows_loaded, loaded_at FROM torah.oshb_import ORDER BY source;
