/**
 * TORAH-APP · ingesta de datos
 *
 *   docker compose run --rm ingest <comando> [opciones]
 *
 * Comandos:
 *   sefaria:index                          Catálogo de libros de Sefaria
 *   sefaria:texts [libros] [--from N --to N]  Textos por capítulo (por defecto los 5 libros de la Torá)
 *   sefaria:links <ref>                    Comentarios/conexiones de un ref (p.ej. "Genesis 1")
 *   sefaria:calendar --from F --to F       Estudio diario de Sefaria (parashá, haftará, Daf Yomi…)
 *   hebcal [--from F --to F]               Eventos, fechas hebreas, zmanim y lecturas (cálculo local)
 *   parashot                               Maestro de las 54 parashot
 *   all [--from F --to F]                  Todo lo anterior (Torá completa + calendarios del rango)
 *
 * Carga por sección desde la exportación oficial de Sefaria (recomendado para volúmenes grandes):
 *   sefaria:sections                       Lista las secciones y cuántos libros tiene cada una
 *   sefaria:bulk <sección> [--dry-run] [--force] [--with-commentary] [--only "Título;Título"] [--match "regex"]
 *                                          p.ej.  sefaria:bulk Mishnah   ·   sefaria:bulk "Talmud/Bavli"
 *   sefaria:connections [--all] [--force]  Conexiones entre textos (por defecto, solo entre libros cargados)
 *   sefaria:structure [--force]            Estructura de los libros cargados (parashot, perakim, nombres)
 *   sefaria:update [--dry-run]             Actualización mensual: recarga solo los archivos que cambiaron
 *   sefaria:dump [--force] [--keep]        Temas y diccionarios desde el volcado de la base de Sefaria (~3 GB)
 *   oshb [--only "Gen;Exod"] [--force]     Etiquetado palabra por palabra del Tanaj (lema, gramática, significado)
 *
 * Fechas en formato YYYY-MM-DD. Si no se indican: desde hoy hasta 365 días después.
 */
import { closeDb } from './db.js';
import { log } from './log.js';
import { ingestSefariaIndex } from './sefaria/index.js';
import { ingestBooks, ingestLinks, TORAH_BOOKS } from './sefaria/texts.js';
import { ingestSefariaCalendar } from './sefaria/calendar.js';
import { ingestSection, listSections } from './sefaria/bulk.js';
import { ingestConnections } from './sefaria/connections.js';
import { ingestStructure } from './sefaria/structure.js';
import { updateFromExport } from './sefaria/update.js';
import { ingestDump } from './sefaria/dump.js';
import { ingestOshb } from './oshb/load.js';
import { ingestHebcalEvents, ingestHebrewDates, ingestZmanim, ingestLeyning, seedParashot } from './hebcal/index.js';
import { isoDate } from './util/dates.js';
import { recordFailure, reportFailures } from './failures.js';

const FLAGS = new Set(['dry-run', 'force', 'with-commentary', 'all', 'keep']);

function parseArgs(argv: string[]) {
  const pos: string[] = [];
  const opt: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      opt[key] = FLAGS.has(key) ? '' : (argv[++i] ?? '');
    }
    else pos.push(a);
  }
  return { pos, opt };
}

function defaultRange(opt: Record<string, string>) {
  const today = new Date();
  const next = new Date(today);
  next.setDate(next.getDate() + 365);
  return { from: opt.from ?? isoDate(today), to: opt.to ?? isoDate(next) };
}

async function runHebcal(from: string, to: string) {
  await ingestHebcalEvents(from, to);
  await ingestHebrewDates(from, to);
  await ingestZmanim(from, to);
  await ingestLeyning(from, to);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { pos, opt } = parseArgs(rest);
  const { from, to } = defaultRange(opt);
  const t0 = Date.now();

  switch (cmd) {
    case 'sefaria:index':
      await ingestSefariaIndex();
      break;
    case 'sefaria:texts':
      await ingestBooks(pos.length ? pos : TORAH_BOOKS, {
        fromChapter: opt.from ? Number(opt.from) : undefined,
        toChapter: opt.to ? Number(opt.to) : undefined,
      });
      break;
    case 'sefaria:links':
      if (!pos[0]) throw new Error('Falta el ref, p.ej.: sefaria:links "Genesis 1"');
      await ingestLinks(pos.join(' '));
      break;
    case 'sefaria:calendar':
      await ingestSefariaCalendar(from, to);
      break;
    case 'hebcal':
      await runHebcal(from, to);
      break;
    case 'sefaria:sections':
      await listSections();
      break;
    case 'sefaria:bulk':
      if (!pos[0]) throw new Error('Falta la sección, p.ej.: sefaria:bulk Mishnah   (ver sefaria:sections)');
      await ingestSection(pos.join(' '), {
        dryRun: 'dry-run' in opt,
        force: 'force' in opt,
        withCommentary: 'with-commentary' in opt,
        only: opt.only ? opt.only.split(';').map((s) => s.trim()) : undefined,
        match: opt.match || undefined,
      });
      break;
    case 'sefaria:connections':
      await ingestConnections({ all: 'all' in opt, force: 'force' in opt });
      break;
    case 'sefaria:structure':
      await ingestStructure({ force: 'force' in opt });
      break;
    case 'sefaria:update':
      await updateFromExport({ dryRun: 'dry-run' in opt });
      break;
    case 'sefaria:dump':
      await ingestDump({ force: 'force' in opt, keep: 'keep' in opt });
      break;
    case 'oshb':
      await ingestOshb({
        force: 'force' in opt,
        only: opt.only ? opt.only.split(';').map((s) => s.trim()).filter(Boolean) : undefined,
      });
      break;
    case 'parashot':
      await seedParashot();
      break;
    case 'all':
      await seedParashot();
      await runHebcal(from, to);
      // Si el catálogo falla, seguir con lo demás y avisarlo en el resumen.
      await ingestSefariaIndex().catch((e) => recordFailure('sefaria:index', e));
      await ingestBooks(TORAH_BOOKS);
      await ingestSefariaCalendar(from, to);
      break;
    case undefined:
    case 'help':
    case '--help':
      console.log(
        'Uso: docker compose run --rm ingest <sefaria:index | sefaria:texts | sefaria:links | sefaria:calendar | sefaria:sections | sefaria:bulk | sefaria:connections | sefaria:structure | sefaria:update | sefaria:dump | oshb | hebcal | parashot | all> [opciones]',
      );
      return;
    default:
      console.log(`Comando desconocido: ${cmd}`);
      console.log(
        'Uso: npm run ingest -- <sefaria:index | sefaria:texts | sefaria:links | sefaria:calendar | hebcal | parashot | all> [opciones]',
      );
      process.exitCode = 1;
  }
  if (reportFailures()) process.exitCode = 1;
  log.info(`listo en ${((Date.now() - t0) / 1000).toFixed(1)} s`);
}

main()
  .catch((e) => {
    log.error(e instanceof Error ? e.stack ?? e.message : e);
    process.exitCode = 1;
  })
  .finally(closeDb);
