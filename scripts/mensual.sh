#!/bin/sh
# =====================================================================
# TORAH-APP · Mantención mensual
#
# Ejecutar a mano o desde cron (el día 3, después de la exportación mensual de Sefaria):
#   sh scripts/mensual.sh                       # todo
#   sh scripts/mensual.sh --sin-respaldo        # sin pg_dump
#
# Pasos (si uno falla, los demás siguen; al final hay un resumen y sale con código 1):
#   1. sefaria:update   textos, conexiones y estructura que cambiaron en la exportación
#   2. sefaria:dump     temas y diccionarios (no hace nada si el volcado no cambió)
#   3. hebcal           eventos, fechas hebreas, zmanim y lecturas: hoy + 365 días
#   4. sefaria:calendar estudio diario de Sefaria, solo los días nuevos al final del rango
#   5. respaldo         pg_dump comprimido en backups/, conserva los últimos BACKUP_KEEP (3)
# =====================================================================
set -u
PATH=$PATH:/usr/local/bin:/usr/bin:/bin   # cron trae un PATH mínimo
cd "$(dirname "$0")/.." || exit 1

# Una sola ejecución a la vez (si cron la lanza mientras otra sigue corriendo, esta se salta).
if command -v flock >/dev/null 2>&1; then
  exec 9>/tmp/torah-app-mensual.lock
  flock -n 9 || { echo "$(date '+%F %T') otra ejecución sigue en curso; se omite"; exit 0; }
fi

BACKUP_KEEP=${BACKUP_KEEP:-3}
RESPALDO=1
[ "${1:-}" = "--sin-respaldo" ] && RESPALDO=0

FALLAS=""
paso() {  # paso "nombre" comando…
  nombre=$1; shift
  echo ""
  echo "===== $(date '+%F %T') · $nombre"
  if "$@"; then echo "----- $nombre: OK"; else echo "----- $nombre: FALLÓ"; FALLAS="$FALLAS $nombre"; fi
}
ingest() { docker compose run --rm -T ingest "$@"; }
sql()    { docker compose exec -T db psql -U torah -d torah -tA -c "$1"; }

echo "##### Mantención mensual TORAH-APP · $(date '+%F %T')"

# La base debe estar arriba (la ingesta espera a que esté lista, pero no la levanta sola con run --rm).
docker compose up -d db >/dev/null 2>&1

paso "sefaria:update" ingest sefaria:update
paso "sefaria:dump"   ingest sefaria:dump
paso "hebcal"         ingest hebcal

# Calendario de Sefaria: desde el día siguiente al último cargado hasta hoy + 365.
calendario() {
  rango=$(sql "SELECT coalesce(max(cal_date) + 1, current_date), current_date + 365 FROM torah.sefaria_calendar_item") || return 1
  desde=${rango%|*}; hasta=${rango#*|}
  if [ -z "$desde" ] || [ -z "$hasta" ]; then echo "no se pudo leer el rango: '$rango'"; return 1; fi
  if [ "$desde" \> "$hasta" ]; then echo "el calendario ya llega hasta $hasta; nada que agregar"; return 0; fi
  echo "agregando días del $desde al $hasta"
  ingest sefaria:calendar --from "$desde" --to "$hasta"
}
paso "sefaria:calendar" calendario

respaldo() {
  mkdir -p backups || return 1
  archivo="backups/torah-$(date +%F).dump"
  docker compose exec -T db pg_dump -U torah -d torah -Fc > "$archivo.part" || { rm -f "$archivo.part"; return 1; }
  mv "$archivo.part" "$archivo"
  echo "respaldo: $archivo ($(du -h "$archivo" | cut -f1))"
  # Conservar solo los últimos BACKUP_KEEP
  ls -1t backups/torah-*.dump 2>/dev/null | tail -n +$((BACKUP_KEEP + 1)) | while read -r viejo; do
    echo "se borra respaldo antiguo: $viejo"; rm -f "$viejo"
  done
}
[ "$RESPALDO" = 1 ] && paso "respaldo" respaldo

echo ""
if [ -n "$FALLAS" ]; then
  echo "##### $(date '+%F %T') terminó CON FALLAS en:$FALLAS (revisa arriba; se puede volver a ejecutar)"
  exit 1
fi
echo "##### $(date '+%F %T') terminó sin fallas"
