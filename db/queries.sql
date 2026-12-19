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
