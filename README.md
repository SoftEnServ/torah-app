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
- En el Talmud, `address[1]` es la cara de la hoja: 3 = 2a, 4 = 2b; `ref` ya viene como `Berakhot 2a:1`.
- En textos con secciones con nombre (Introducción…), la sección va en la columna `node`.
- Consultas 14 a 17 de `db/queries.sql`: avance, fallas y ejemplos de Mishná y Talmud.

**Base existente:** antes de la primera carga por sección, aplica la migración una sola vez:
`docker compose exec -T db psql -U torah -d torah < db/migrations/002_carga_por_seccion.sql`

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
- **Sefaria**: cada versión de texto tiene su licencia en `sefaria_version.license`. Algunas traducciones no
  permiten uso comercial; revisa antes de publicar.
