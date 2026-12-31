# TORAH-APP · Ingesta de datos

Descarga datos de **Sefaria** (textos, versiones, comentarios, calendario de estudio) y calcula el calendario
judío con las bibliotecas oficiales de **Hebcal** (fiestas, velas, havdalá, parashá, fechas hebreas, zmanim,
lecturas de Torá), y lo guarda todo en **PostgreSQL 19**.

- Sefaria se consulta por su API web, con pausa entre llamadas y reintentos automáticos. Cada respuesta
  queda guardada en `torah.api_response`.
- Hebcal se calcula **localmente** con `@hebcal/core`, `@hebcal/leyning` y `@hebcal/rest-api` (las mismas
  bibliotecas que usa hebcal.com). No hay límite de solicitudes y funciona sin conexión. El JSON que se guarda
  en `raw` tiene el mismo formato que la API web.

## Requisitos

- Docker con Docker Compose. **No hace falta instalar Node.js**: la ingesta corre en su propio contenedor
  (Node 26 LTS) y se conecta a la base por la red interna de Docker.

## Puesta en marcha

```bash
cp .env.example .env                      # completar DB_REPO_DIR y POSTGRES_PASSWORD
docker compose up -d db                   # PostgreSQL 19; crea el esquema la primera vez
docker compose build ingest               # construye la imagen de ingesta
docker compose run --rm ingest all        # Torá completa + calendarios de los próximos 12 meses
```

`run --rm` crea un contenedor, ejecuta el comando y lo borra al terminar. La base sigue corriendo.
Si cambias el código en `src/`, vuelve a ejecutar `docker compose build ingest`.

> El esquema (`db/schema.sql`) se aplica automáticamente **solo cuando la carpeta de datos está vacía**.
> Si cambias el esquema después, aplícalo a mano: `docker compose exec -T db psql -U torah -d torah < db/schema.sql`
> (en una base nueva) o con una migración.

## Comandos

Todos se ejecutan como `docker compose run --rm ingest <comando>`:

| Comando | Qué hace |
|---|---|
| `parashot` | Las 54 parashot con su referencia y aliyot |
| `hebcal --from 2027-01-01 --to 2027-12-31` | Eventos, fechas hebreas, zmanim y lecturas de Torá |
| `sefaria:index` | Catálogo completo de libros de Sefaria |
| `sefaria:texts` | Los 5 libros de la Torá, capítulo por capítulo |
| `sefaria:texts Psalms Ruth` | Otros libros (textos simples capítulo/versículo) |
| `sefaria:texts Genesis --from 1 --to 3` | Solo algunos capítulos |
| `sefaria:links "Genesis 1"` | Comentarios y conexiones de un capítulo |
| `sefaria:calendar --from 2026-12-17 --to 2027-01-31` | Estudio diario de Sefaria |
| `all` | Todo lo anterior (sin links) |

Sin `--from/--to`, los comandos de calendario usan desde hoy hasta 365 días después.
Todos los comandos se pueden volver a ejecutar: actualizan lo que ya existe en vez de duplicarlo.

Tiempos aproximados: Hebcal, 1 año ≈ 2 s. Sefaria, la Torá completa son 187 capítulos ≈ 1–2 min;
el calendario de Sefaria es una llamada por día (365 días ≈ 2–3 min).

### Carga por sección: Torá oral y el resto de la biblioteca

Para volúmenes grandes no se usa la API (Sefaria pide no hacerlo), sino su **exportación oficial**: un archivo
completo por libro y versión, con un índice que se actualiza cada mes. Se carga el original en hebreo/arameo y
la traducción al inglés; los comentarios (Rashí, Tosafot, Bartenura…) quedan fuera salvo `--with-commentary`.

```bash
docker compose run --rm ingest sefaria:sections                      # secciones disponibles
docker compose run --rm ingest sefaria:bulk Mishnah --dry-run        # qué se cargaría, sin descargar
docker compose run -d --name torah-bulk ingest sefaria:bulk Mishnah  # carga en segundo plano
docker logs -f torah-bulk
```

Orden sugerido: `Mishnah`, `Talmud/Bavli`, `Talmud/Yerushalmi`, `Tosefta`, `Midrash`, `Halakhah`.

- Cada libro se guarda completo o no se guarda (una transacción por libro).
- `sefaria_import` registra cada libro e idioma (`done`, `failed`, `missing`). Repetir el comando salta lo cargado
  y reintenta lo que falló. `--force` recarga todo; `--only "Título;Título"` carga solo esos libros.
- `--with-commentary --match "regex"` carga comentarios elegidos por título, p.ej.
  `sefaria:bulk Mishnah --with-commentary --match "^Bartenura on "`.
- En el Talmud, `address[1]` es la cara de la hoja: 3 = 2a, 4 = 2b; `ref` ya viene como `Berakhot 2a:1`.
- En textos con secciones con nombre (Introducción…), la sección va en la columna `node`.
- Consultas 14 a 17 de `db/queries.sql`: avance, fallas y ejemplos de Mishná y Talmud.

### Conexiones entre textos y estructura de los libros

```bash
docker compose run --rm ingest sefaria:structure          # parashot, perakim, nombres en hebreo… de los libros cargados
docker compose run -d --name torah-links ingest sefaria:connections   # ~700 MB de CSV; en segundo plano
```

- `sefaria:connections` guarda solo las conexiones cuyos dos libros están cargados (lo que la app puede mostrar).
  `--all` las guarda todas. Si después cargas más libros, repite con `--force`.
- `sefaria:structure` procesa los libros con texto que aún no tienen estructura; `--force` los rehace.
- `torah.addr_in(posición, inicio, fin)` dice si una posición cae dentro de un rango (por prefijo:
  un rango de versículo incluye sus comentarios). Ver consultas 18 a 22 de `db/queries.sql`.

### Mantención mensual automática

`scripts/mensual.sh` hace todo lo que hay que repetir cada mes, en orden: `sefaria:update`, `sefaria:dump`
(no hace nada si el volcado no cambió), Hebcal para los próximos 12 meses, el calendario de Sefaria solo para
los días nuevos, y un respaldo con `pg_dump` en `backups/` (conserva los últimos 3; `BACKUP_KEEP=N` para otro
número). Si un paso falla, los demás siguen y al final hay un resumen. Dos ejecuciones no se cruzan.

```bash
sh scripts/mensual.sh                    # a mano
sh scripts/mensual.sh --sin-respaldo     # sin pg_dump
```

En cron (`crontab -e`), el día 3 de cada mes a las 04:17, con la ruta completa del proyecto:

```
17 4 3 * * sh /ruta/a/torah-app/scripts/mensual.sh >> /ruta/a/torah-app/logs/mensual.log 2>&1
```

Los respaldos se restauran con `pg_restore`; cópialos también fuera del equipo.

### Actualización mensual

Sefaria regenera su exportación el día 2 de cada mes. `sefaria:update` compara la huella (ETag) de cada
archivo ya cargado con la actual, sin descargarlo, y vuelve a cargar solo lo que cambió: textos, estructura y
conexiones (incluidos archivos de conexiones nuevos o eliminados).

```bash
docker compose run --rm ingest sefaria:update --dry-run   # qué cambiaría, sin tocar nada
docker compose run --rm ingest sefaria:update
```

- **Primera vez:** lo cargado antes de la migración 006 no tiene huella; la primera ejecución solo la registra
  (línea base). Hazlo antes del día 2 del mes siguiente a tu carga, para que la línea base corresponda a la
  misma exportación de la que cargaste.
- Si un archivo nuevo viene vacío o ya no existe, se conserva lo cargado y se informa.
- Libros que Sefaria agregue después no se incorporan solos: repite `sefaria:bulk` de esa sección
  (salta lo ya cargado). Si cargas libros nuevos, repite `sefaria:connections --force` para sus conexiones.

### Temas y diccionarios (volcado de la base de Sefaria)

Los temas (Shabbat, Teshuvá, Abraham…) con sus textos, y los diccionarios (Jastrow, BDB, Klein…) con las formas
flexionadas de cada palabra, no están en la exportación y por la API serían decenas de miles de llamadas.
Vienen del volcado de la base que Sefaria publica para desarrolladores (`dump_small.tar.gz`, ~3 GB). No hace
falta MongoDB: el comando lee los archivos del volcado directamente.

```bash
mkdir -p cache                                                 # carpeta de descarga (o DUMP_CACHE_DIR en .env)
nohup docker compose run --rm -T ingest sefaria:dump > carga-volcado.log 2>&1 &
```

- Descarga el volcado (si se corta, continúa donde quedó), extrae solo temas y diccionarios, carga cada
  colección en una transacción y al terminar bien borra el archivo (`--keep` para conservarlo).
- Si el volcado no cambió desde la última carga, no hace nada; `--force` recarga.
- Se omiten los vínculos de temas a hojas de estudio de usuarios.
- `torah.lookup_word('וַיֹּאמֶר')` devuelve las entradas de diccionario de una palabra tal como aparece.
- **Licencias:** cada diccionario tiene su atribución en `torah.lexicon`; revísala antes de publicar.
- Consultas 25 a 30 de `db/queries.sql`.

### Búsqueda sin niqud

`torah.search(q, lang, book, whole_word, lim, category, skip)` busca en todos los textos ignorando niqud, te'amim, maqaf y
puntuación; la consulta puede escribirse con o sin vocales. Usa un índice de trigramas (`pg_trgm`), así que es
rápida en millones de segmentos; búsquedas de 1 o 2 letras no aprovechan el índice y son más lentas.
Los resultados siguen el orden de la biblioteca (Tanaj, Mishná, Talmud…; textos antes que comentarios);
`category` filtra por sección y `skip` sirve para paginar.
`torah.he_plain(texto)` muestra cómo queda un texto normalizado. Ver consulta 23 de `db/queries.sql`.

**Base existente:** aplica una sola vez cada migración que no tengas, en orden:
`docker compose exec -T db psql -U torah -d torah < db/migrations/00N_….sql` (002, 003, 004…).

### Etiquetado palabra por palabra del Tanaj (OSHB)

```bash
docker compose run --rm ingest oshb                       # los 39 libros (~305.000 palabras, unos minutos)
docker compose run --rm ingest oshb --only "Genesis"      # solo algunos (nombre de Sefaria o código OSHB: Gen;Ps)
```

Carga el [Open Scriptures Hebrew Bible](https://hb.openscriptures.org/): cada palabra del Tanaj con su lema
(número de Strong aumentado), su gramática y la acepción breve de ese lema, más el diccionario de Strong.
Después agrega, de [STEPBible TAHOT](https://STEPBible.github.io/STEPBible-Data), la glosa de cada palabra
**en su contexto** (`gloss_context`: אֱלֹהִים = "God" en Génesis 1:1, no "gods"). TAHOT numera las palabras a su
manera, así que se emparejan con OSHB versículo por versículo comparando las consonantes; el registro avisa si
un libro queda con menos del 95% de sus palabras glosadas.
Cada palabra lleva también su transliteración sefaradí generada desde el niqud, en dos variantes:
`translit_en` (ח = ch, כ = kh) y `translit_es` (ח = j, כ = j). Álef y áyin van con apóstrofo solo entre dos
vocales (ve'et, yisra'el). El Nombre se translitera como se lee (Adonai).
Los libros que no cambiaron se saltan (salvo `--force`).

- `torah.word_tooltip('Genesis', 1, 1)`: la ventana emergente de cada palabra del versículo. `in_context` es lo que
  significa ahí; `sense`, la acepción general. Si cargaste el volcado, la columna `sefaria` trae además la entrada
  de *BDB Augmented Strong* con el mismo número.
- `torah.verse_text('Genesis', 1, 1)`: la traducción del versículo, para mostrarla junto a la ventana.
- `torah.en_to_he('light')`: de una palabra en inglés al hebreo vocalizado. Primero lo que el texto traduce así
  (`glossed_as` = cuántas veces), con un ejemplo; después las coincidencias en los diccionarios.

Ver consultas 31 a 34 de `db/queries.sql`. **Base existente:** aplica antes las migraciones
`009_etiquetado_oshb.sql` y `010_glosas_en_contexto.sql` que no tengas.

### Atajos con npm (opcional)

Si tienes Node instalado, `package.json` trae atajos para lo mismo: `npm run db:up`, `npm run ingest:build`,
`npm run ingest -- all`, `npm run db:psql`. Para trabajar en el código sin reconstruir la imagen:
`npm install` y `npm run dev -- hebcal` (ejecuta en tu equipo contra `localhost:${POSTGRES_PORT}`).

## Revisar los datos

```bash
# todas las consultas de una vez
docker compose exec -T db psql -U torah -d torah < db/queries.sql

# o una consola interactiva para pegar consultas sueltas
docker compose exec db psql -U torah -d torah
```

`db/queries.sql` trae consultas listas: conteos por tabla, Génesis 1 en paralelo hebreo/traducción, los zmanim
de hoy, el próximo Shabat, las fiestas del año, la lectura del próximo Shabat aliyá por aliyá, y el texto de
la primera aliyá cruzando Hebcal con Sefaria. También sirve cualquier cliente gráfico (DBeaver, pgAdmin,
TablePlus) conectado a `localhost:${POSTGRES_PORT}`, base `torah`, usuario `torah`.

## Estructura

```
db/schema.sql        Esquema (se crea al iniciar el contenedor)
db/queries.sql       Consultas de revisión
Dockerfile           Imagen de ingesta (Node 26 LTS)
src/cli.ts           Punto de entrada de los comandos
src/config.ts        Lee .env (base de datos, Sefaria, ubicación)
src/sefaria/         Cliente HTTP y cargas de Sefaria
src/hebcal/          Cálculos locales de Hebcal
```

## Licencias de los datos

- **Hebcal**: CC BY 4.0. Hay que dar crédito visible a Hebcal.com.
- **Open Scriptures Hebrew Bible** (tabla `oshb_*`): CC BY 4.0. Hay que dar crédito visible al
  "Open Scriptures Hebrew Bible Project". El texto del Códice de Leningrado (WLC) es de dominio público.
- **STEPBible TAHOT** (`oshb_word.gloss_context`, `gloss_full`, `dstrong`, tabla `oshb_gloss`): CC BY 4.0. Hay que
  dar crédito a "Tyndale House, Cambridge / STEPBible.org" con enlace a https://STEPBible.github.io/STEPBible-Data.
  Piden no publicar copias del archivo original (cargarlo en tu base y mostrarlo en la app está permitido).
- **Sefaria**: cada versión de texto tiene su licencia en `sefaria_version.license`. Algunas traducciones no
  permiten uso comercial; revisa antes de publicar.
