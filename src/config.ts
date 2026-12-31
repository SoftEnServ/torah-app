import { readFileSync, existsSync } from 'node:fs';

/** Carga .env simple (KEY=VALUE) sin dependencias externas. Las variables ya definidas en el entorno tienen prioridad. */
function loadDotEnv(path = '.env') {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    const [, key, raw] = m;
    const value = raw.replace(/^(['"])(.*)\1$/, '$2');
    if (process.env[key] === undefined) process.env[key] = value;
  }
}
loadDotEnv();

function splitVersions(v: string): string[] {
  return v.split(v.includes(';') ? ';' : ',').map((s) => s.trim()).filter(Boolean);
}

/** Variable de entorno; una variable vacía cuenta como no definida. */
const env = (k: string, def?: string) => (process.env[k] ? process.env[k] : def);

export const config = {
  db: {
    connectionString:
      env('DATABASE_URL') ??
      `postgres://${env('POSTGRES_USER', 'torah')}:${encodeURIComponent(env('POSTGRES_PASSWORD') ?? '')}` +
        `@${env('POSTGRES_HOST', 'localhost')}:${env('POSTGRES_PORT', '5432')}/${env('POSTGRES_DB', 'torah')}`,
  },
  sefaria: {
    baseUrl: env('SEFARIA_BASE_URL', 'https://www.sefaria.org')!,
    apiKey: env('SEFARIA_API_KEY'),
    /**
     * Versiones a descargar por capítulo: source = hebreo original; luego traducciones por idioma
     * (spanish, english) o una versión exacta con 'idioma|Título de la versión'.
     * Separador: ';' (o ',' si no hay ningún ';', por compatibilidad; los títulos pueden llevar comas).
     */
    versions: splitVersions(env('SEFARIA_VERSIONS', 'source;spanish;english')!),
    /** text_only = texto limpio sin HTML ni notas. Otras: default | strip_only_footnotes | wrap_all_entities */
    returnFormat: env('SEFARIA_RETURN_FORMAT', 'text_only')!,
    /** Pausa mínima entre solicitudes (ms) para no sobrecargar a Sefaria. */
    minIntervalMs: Number(env('SEFARIA_MIN_INTERVAL_MS', '300')),
    diaspora: env('SEFARIA_DIASPORA', '1') === '1',
    custom: env('SEFARIA_CUSTOM', 'sephardi')!, // ashkenazi | sephardi | edot hamizrach
  },
  /** Carga por sección desde la exportación oficial de Sefaria (comando sefaria:bulk). */
  export: {
    indexUrl: env('SEFARIA_EXPORT_INDEX', 'https://raw.githubusercontent.com/Sefaria/Sefaria-Export/master/books.json')!,
    /** Vacío = usar las URL del índice (storage.googleapis.com/sefaria-export). */
    baseUrl: env('SEFARIA_EXPORT_BASE_URL'),
    /** Idiomas a cargar: he = hebreo/arameo original, en = inglés. */
    languages: env('SEFARIA_EXPORT_LANGS', 'he,en')!.split(',').map((s) => s.trim()).filter((s): s is 'he' | 'en' => s === 'he' || s === 'en'),
    /** Versiones preferidas, en orden; separadas por ';'. Si un libro no tiene ninguna, se usa la más común de la sección. */
    prefer: splitVersions(env('SEFARIA_EXPORT_PREFER', [
      // Comentarios sobre la Torá (inglés): Chavel (Ramban), Strickman (Ibn Ezra), Metsudah (Rashí),
      // Munk (Or HaJaim y Sforno). El orden importa: Chavel/Strickman antes que Munk.
      'Commentary on the Torah by Ramban Nachmanides. Translated and annotated by Charles B. Chavel. New York, Shilo Pub. House, 1971-1976',
      "Ibn Ezra's commentary on the Pentateuch, tran. and annot. by H. Norman Strickman and Arthur M. Silver. Menorah Pub., 1988-2004",
      'Rashi Chumash, Metsudah Publications, 2009',
      'Or Hachayim, trans. Eliyahu Munk', 'Eliyahu Munk, HaChut Hameshulash',
      // Rashí sobre Profetas y Escritos (inglés): traducción completa de Judaica Press (28 libros)
      'The Judaica Press complete Tanach with Rashi, translated by A. J. Rosenberg',
      // Tanaj: las mismas versiones que la Torá ya cargada (texto masorético con te'amim + JPS)
      'Miqra according to the Masorah', 'THE JPS TANAKH Gender-Sensitive Edition',
      // Kitzur Shulján Aruj (antes que Torat Emet 357, que también lo tiene)
      'Wikisource Kitzur Shulchan Aruch - Menukad',
      // Mishná: edición con niqud + traducción completa de los 63 tratados
      'Torat Emet 357', 'Mishnah Yomit by Dr. Joshua Kulp',
      // Talmud Bavli: William Davidson (Steinsaltz) vocalizado + inglés; Vilna y Soncino para tratados menores
      'William Davidson Edition - Vocalized Aramaic', 'William Davidson Edition - English',
      'Talmud Bavli, Vilna 1883 ed.', 'The Minor Tractates of the Talmud, trans. A. Cohen, London Soncino Press, 1965',
      // Talmud Yerushalmi: Guggenheimer en ambos idiomas (misma división en segmentos)
      'The Jerusalem Talmud, edition by Heinrich W. Guggenheimer. Berlin, De Gruyter, 1999-2015',
      'The Jerusalem Talmud, translation and commentary by Heinrich W. Guggenheimer. Berlin, De Gruyter, 1999-2015',
      // Tosefta: códice de Viena (Lieberman)
      'The Tosefta according to to codex Vienna. Third Augmented Edition, JTS 2001',
      // Midrash Rabbah: traducción completa de Sefaria
      'The Sefaria Midrash Rabbah, 2022',
      // Mishné Torá: traducción de Touger (86 de 88 libros)
      'Mishneh Torah, trans. by Eliyahu Touger. Jerusalem, Moznaim Pub. c1986-c2007',
      // Kitzur Shulján Aruj: traducción Metsudah
      'Kitzur Shulchan Aruch, trans. Rabbi Avrohom Davis, Metsudah Pub., 1996',
      // Ediciones vocalizadas de Sefaria (Ramban, Sforno, Or HaJaim y otras obras)
      'Sefaria Vocalized Edition',
    ].join(';'))!),
  },
  /** Volcado de la base de Sefaria (comando sefaria:dump): temas y diccionarios. */
  dump: {
    url: env('SEFARIA_DUMP_URL', 'https://storage.googleapis.com/sefaria-mongo-backup/dump_small.tar.gz')!,
    /** Carpeta de descarga. En Docker es /app/cache, montada desde DUMP_CACHE_DIR del equipo. */
    dir: env('SEFARIA_DUMP_DIR', 'cache')!,
  },
  /** Etiquetado palabra por palabra del Tanaj (comando oshb): Open Scriptures Hebrew Bible, CC BY 4.0. */
  oshb: {
    textUrl: env('OSHB_TEXT_URL', 'https://raw.githubusercontent.com/openscriptures/morphhb/master/wlc')!,
    lexiconUrl: env('OSHB_LEXICON_URL', 'https://raw.githubusercontent.com/openscriptures/HebrewLexicon/master')!,
    /** Glosas en contexto: STEPBible TAHOT, CC BY 4.0 (Tyndale House, Cambridge / STEPBible.org) */
    tahotUrl: env('TAHOT_URL', 'https://raw.githubusercontent.com/STEPBible/STEPBible-Data/master/Translators%20Amalgamated%20OT%2BNT')!,
  },
  location: {
    geonameid: Number(env('LOCATION_GEONAMEID', '3871336')),
    city: env('LOCATION_CITY', 'Santiago')!,
    title: env('LOCATION_TITLE', 'Santiago, Santiago Metropolitan, Chile')!,
    country: env('LOCATION_COUNTRY', 'Chile')!,
    admin1: env('LOCATION_ADMIN1', 'Santiago Metropolitan')!,
    cc: env('LOCATION_CC', 'CL')!,
    latitude: Number(env('LOCATION_LAT', '-33.45694')),
    longitude: Number(env('LOCATION_LON', '-70.64827')),
    tzid: env('LOCATION_TZID', 'America/Santiago')!,
    israel: env('LOCATION_ISRAEL', '0') === '1',
    candleMins: Number(env('CANDLE_MINUTES', '18')),
    /** Vacío = havdalá al anochecer (8.5°), igual que M=on en Hebcal. */
    havdalahMins: env('HAVDALAH_MINUTES') ? Number(env('HAVDALAH_MINUTES')) : undefined,
  },
};
