#!/bin/sh
# Segunda tanda de comentarios (elegidos el 22-12-2026). Uso, desde la carpeta del proyecto:
#   nohup sh scripts/cargar-comentarios-2.sh > carga-comentarios-2.log 2>&1 &
# Se puede repetir: salta lo ya cargado y reintenta solo lo que falló.
run() { docker compose run --rm -T ingest sefaria:bulk "$1" --with-commentary --match "$2"; }

NACH="Joshua|Judges|I Samuel|II Samuel|I Kings|II Kings|Isaiah|Jeremiah|Ezekiel|Hosea|Joel|Amos|Obadiah|Jonah|Micah|Nahum|Habakkuk|Zephaniah|Haggai|Zechariah|Malachi|Psalms|Proverbs|Job|Song of Songs|Ruth|Lamentations|Ecclesiastes|Esther|Daniel|Ezra|Nehemiah|I Chronicles|II Chronicles"

# Torá: Rashbam, Kli Yakar, Malbim, Jizkuni
run Tanakh "^((Rashbam|Kli Yakar|Malbim) on (Genesis|Exodus|Leviticus|Numbers|Deuteronomy)|Chizkuni)\$"
# Profetas y Escritos: Rashí, Radak, Metzudat David y Tzión, Malbim, Ralbag
run Tanakh "^(Rashi|Radak|Metzudat David|Metzudat Zion|Malbim|Ralbag) on ($NACH)\$"
# Talmud Bavli: Rif, Rosh, Steinsaltz, Ritva, Rashba
run Talmud/Bavli "^(Rif |Rosh on |Steinsaltz on |Ritva on |Rashba on )"
# Talmud Yerushalmi: Penei Moshe
run Talmud/Yerushalmi "^Penei Moshe on Jerusalem Talmud "
# Mishná: Rambam, Tosafot Yom Tov, Yajin y Boaz (Tiferet Israel)
run Mishnah "^(Rambam|Tosafot Yom Tov|Yachin|Boaz) on Mishnah "
# Mishné Torá: Raavad, Lejem Mishné, Mishné LaMelej
run Halakhah "^(Hasagot HaRa'avad|Lechem Mishneh|Mishneh LaMelech) on Mishneh Torah, "
# Shulján Aruj: Maguen Avraham, Taz (Oraj Jaim), Biur Halajá, Shaj
run Halakhah "^(Magen Avraham|Biur Halacha|Turei Zahav on Shulchan Arukh, Orach Chayim|Siftei Kohen on Shulchan Arukh, .*)\$"

# Conexiones de los libros nuevos (recarga los archivos de conexiones con el filtro actualizado)
docker compose run --rm -T ingest sefaria:connections --force
# Estructura de los libros nuevos (solo los que aún no la tienen)
docker compose run --rm -T ingest sefaria:structure
