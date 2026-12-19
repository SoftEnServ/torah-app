-- =====================================================================
-- Migración 003 · Versión planificada en la carga por sección
-- Aplicar UNA vez sobre una base existente:
--   docker compose exec -T db psql -U torah -d torah < db/migrations/003_version_planificada.sql
-- (Una base nueva ya la trae incluida en db/schema.sql.)
--
-- planned_version = versión que eligió el plan; version_title = la que realmente se cargó
-- (pueden diferir si la elegida venía vacía y se usó una alternativa).
-- =====================================================================
BEGIN;
SET search_path TO torah, public;

ALTER TABLE sefaria_import ADD COLUMN IF NOT EXISTS planned_version text;
-- Lo ya cargado se considera planificado tal cual, para no volver a descargarlo.
UPDATE sefaria_import SET planned_version = version_title WHERE planned_version IS NULL AND status = 'done';

COMMIT;
