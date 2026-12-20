-- =====================================================================
-- Migración 006 · Actualizaciones mensuales (comando sefaria:update)
-- Aplicar UNA vez sobre una base existente:
--   docker compose exec -T db psql -U torah -d torah < db/migrations/006_actualizaciones.sql
-- (Una base nueva ya la trae incluida en db/schema.sql.)
--
-- Se guarda la huella (ETag) de cada archivo descargado de la exportación. Cambia cuando cambia el
-- contenido, así la actualización recarga solo lo que cambió. Lo cargado antes de esta migración no
-- tiene huella: la primera actualización la registra sin recargar nada (línea base).
-- =====================================================================
BEGIN;
SET search_path TO torah, public;

ALTER TABLE sefaria_import   ADD COLUMN IF NOT EXISTS remote_etag text;
ALTER TABLE text_link_import ADD COLUMN IF NOT EXISTS remote_etag text;
ALTER TABLE sefaria_book     ADD COLUMN IF NOT EXISTS schema_etag text;

COMMIT;
