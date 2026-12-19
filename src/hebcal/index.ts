/**
 * Ingesta de Hebcal calculada LOCALMENTE con las bibliotecas oficiales (@hebcal/core, @hebcal/leyning,
 * @hebcal/rest-api). No llama a hebcal.com: no hay límite de solicitudes y funciona sin conexión.
 * El JSON de cada evento es el mismo que entrega la API web (/hebcal?cfg=json), generado con eventsToClassicApi.
 */
import { HebrewCalendar, Location, HDate, Zmanim, GeoLocation, getHolidaysOnDate, parshiot } from '@hebcal/core';
import type { CalOptions, Event } from '@hebcal/core';
import { getLeyningOnDate, getLeyningForParsha } from '@hebcal/leyning';
import { eventToClassicApiObject } from '@hebcal/rest-api';
import { config } from '../config.js';
import { pool, tx, json } from '../db.js';
import { log } from '../log.js';
import { eachDay, localNoon } from '../util/dates.js';

const L = config.location;

function makeLocation() {
  return new Location(L.latitude, L.longitude, L.israel, L.tzid, L.city, L.cc, L.geonameid);
}

export async function upsertLocation() {
  await pool.query(
    `INSERT INTO torah.hebcal_location
       (geonameid, title, city, asciiname, tzid, latitude, longitude, cc, country, admin1, is_israel, candle_minutes, havdalah_minutes)
     VALUES ($1,$2,$3,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (geonameid) DO UPDATE SET
       title = EXCLUDED.title, city = EXCLUDED.city, tzid = EXCLUDED.tzid, latitude = EXCLUDED.latitude,
       longitude = EXCLUDED.longitude, is_israel = EXCLUDED.is_israel,
       candle_minutes = EXCLUDED.candle_minutes, havdalah_minutes = EXCLUDED.havdalah_minutes`,
    [L.geonameid, L.title, L.city, L.tzid, L.latitude, L.longitude, L.cc, L.country, L.admin1, L.israel,
     L.candleMins, L.havdalahMins ?? null],
  );
}

/** Fiestas, velas, havdalá, parashá, Rosh Jodesh, Omer, ayunos… → torah.hebcal_event */
export async function ingestHebcalEvents(from: string, to: string) {
  await upsertLocation();
  const options: CalOptions = {
    start: localNoon(from),
    end: localNoon(to),
    location: makeLocation(),
    il: L.israel,
    candlelighting: true,
    candleLightingMins: L.candleMins,
    ...(L.havdalahMins != null ? { havdalahMins: L.havdalahMins } : {}),
    sedrot: true,
    omer: true,
    shabbatMevarchim: true,
    yomKippurKatan: false,
    locale: 'en',
  };
  const events: Event[] = HebrewCalendar.calendar(options);

  let n = 0;
  await tx(async (c) => {
    await c.query(
      `DELETE FROM torah.hebcal_event WHERE geonameid IS NOT DISTINCT FROM $1 AND is_israel = $2
         AND event_date BETWEEN $3 AND $4`,
      [L.geonameid, L.israel, from, to],
    );
    for (const ev of events) {
      const item = eventToClassicApiObject(ev, { ...options, heDateParts: true }, true) as any;
      const timed = typeof item.date === 'string' && item.date.length > 10;
      await c.query(
        `INSERT INTO torah.hebcal_event
           (geonameid, is_israel, event_date, event_time, category, subcat, title, title_orig, hebrew, hdate,
            memo, link, yomtov, leyning, raw)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         ON CONFLICT DO NOTHING`,
        [L.geonameid, L.israel, item.date.slice(0, 10), timed ? item.date : null, item.category, item.subcat ?? null,
         item.title, item.title_orig ?? null, item.hebrew ?? null, item.hdate ?? null, item.memo ?? null,
         item.link ?? null, item.yomtov === true, json(item.leyning), json(item)],
      );
      n++;
    }
  });
  log.info(`hebcal eventos ${from} → ${to}: ${n}`);
}

/** Conversión gregoriano → hebreo de cada día del rango → torah.hebcal_hebrew_date */
export async function ingestHebrewDates(from: string, to: string) {
  let n = 0;
  await tx(async (c) => {
    for (const day of eachDay(from, to)) {
      const hd = new HDate(localNoon(day));
      const events = (getHolidaysOnDate(hd, L.israel) ?? []).map((e) => e.render('en'));
      const sedra = HebrewCalendar.getSedra(hd.getFullYear(), L.israel);
      if (hd.getDay() === 6) {
        const p = sedra.lookup(hd);
        if (!p.chag) events.unshift(`Parashat ${p.parsha.join('-')}`);
      }
      const heParts = { y: hd.renderGematriya().split(' ').at(-1), m: hd.getMonthName(), d: hd.getDate() };
      await c.query(
        `INSERT INTO torah.hebcal_hebrew_date (gdate, after_sunset, hy, hm, hd, hebrew, he_date_parts, events)
         VALUES ($1,false,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (gdate, after_sunset) DO UPDATE SET hy = EXCLUDED.hy, hm = EXCLUDED.hm, hd = EXCLUDED.hd,
           hebrew = EXCLUDED.hebrew, he_date_parts = EXCLUDED.he_date_parts, events = EXCLUDED.events`,
        [day, hd.getFullYear(), hd.getMonthName(), hd.getDate(), hd.renderGematriya(), json(heParts), events],
      );
      n++;
    }
  });
  log.info(`hebcal fechas hebreas ${from} → ${to}: ${n} días`);
}

/** Zmanim diarios para la ubicación configurada → torah.hebcal_zmanim */
export async function ingestZmanim(from: string, to: string) {
  await upsertLocation();
  const gloc = new GeoLocation(L.city, L.latitude, L.longitude, 0, L.tzid);
  const iso = (d: Date) => (Number.isNaN(d.getTime()) ? null : Zmanim.formatISOWithTimeZone(L.tzid, d));
  let n = 0;
  await tx(async (c) => {
    for (const day of eachDay(from, to)) {
      const z = new Zmanim(gloc, localNoon(day), false);
      const times: Record<string, string | null> = {
        chatzotNight: iso(z.chatzotNight()),
        alotHaShachar: iso(z.alotHaShachar()),
        misheyakir: iso(z.misheyakir()),
        misheyakirMachmir: iso(z.misheyakirMachmir()),
        dawn: iso(z.dawn()),
        sunrise: iso(z.sunrise()),
        sofZmanShma: iso(z.sofZmanShma()),
        sofZmanShmaMGA: iso(z.sofZmanShmaMGA()),
        sofZmanTfilla: iso(z.sofZmanTfilla()),
        sofZmanTfillaMGA: iso(z.sofZmanTfillaMGA()),
        chatzot: iso(z.chatzot()),
        minchaGedola: iso(z.minchaGedola()),
        minchaKetana: iso(z.minchaKetana()),
        plagHaMincha: iso(z.plagHaMincha()),
        sunset: iso(z.sunset()),
        beinHaShmashos: iso(z.beinHaShmashos()),
        dusk: iso(z.dusk()),
        tzeit7083deg: iso(z.tzeit(7.083)),
        tzeit85deg: iso(z.tzeit(8.5)),
        tzeit42min: iso(z.sunsetOffset(42, true)),
        tzeit50min: iso(z.sunsetOffset(50, true)),
        tzeit72min: iso(z.sunsetOffset(72, true)),
      };
      await c.query(
        `INSERT INTO torah.hebcal_zmanim
           (geonameid, zdate, alot_hashachar, sunrise, sof_zman_shma, sof_zman_tfilla, chatzot, mincha_gedola,
            plag_hamincha, sunset, tzeit_85deg, times)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT (geonameid, zdate) DO UPDATE SET
           alot_hashachar = EXCLUDED.alot_hashachar, sunrise = EXCLUDED.sunrise, sof_zman_shma = EXCLUDED.sof_zman_shma,
           sof_zman_tfilla = EXCLUDED.sof_zman_tfilla, chatzot = EXCLUDED.chatzot, mincha_gedola = EXCLUDED.mincha_gedola,
           plag_hamincha = EXCLUDED.plag_hamincha, sunset = EXCLUDED.sunset, tzeit_85deg = EXCLUDED.tzeit_85deg,
           times = EXCLUDED.times`,
        [L.geonameid, day, times.alotHaShachar, times.sunrise, times.sofZmanShma, times.sofZmanTfilla, times.chatzot,
         times.minchaGedola, times.plagHaMincha, times.sunset, times.tzeit85deg, json(times)],
      );
      n++;
    }
  });
  log.info(`hebcal zmanim ${from} → ${to}: ${n} días (${L.city})`);
}

const aliyahStr = (a: any) => (a?.k ? `${a.k} ${a.b}-${a.e}` : null);

/** Maestro de las 54 parashot con su referencia y aliyot → torah.parasha */
export async function seedParashot() {
  let n = 0;
  for (let i = 0; i < parshiot.length; i++) {
    const name = parshiot[i];
    const l: any = getLeyningForParsha(name);
    const aliyot = ['1', '2', '3', '4', '5', '6', '7', 'M'].map((k) => aliyahStr(l.fullkriyah?.[k])).filter(Boolean);
    await pool.query(
      `INSERT INTO torah.parasha (num, name_en, name_he, sefaria_name, book, full_ref, aliyot)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (num) DO UPDATE SET name_en = EXCLUDED.name_en, name_he = EXCLUDED.name_he,
         sefaria_name = EXCLUDED.sefaria_name, book = EXCLUDED.book, full_ref = EXCLUDED.full_ref, aliyot = EXCLUDED.aliyot`,
      [i + 1, name, l.name?.he ?? null, name.replace(/-/g, ' '), l.fullkriyah?.['1']?.k ?? null, l.summary ?? null, aliyot],
    );
    n++;
  }
  log.info(`parashot: ${n}`);
}

/** Lecturas de Torá (Shabat, fiestas, lunes y jueves) → torah.hebcal_leyning */
export async function ingestLeyning(from: string, to: string) {
  let n = 0;
  await tx(async (c) => {
    for (const day of eachDay(from, to)) {
      const hd = new HDate(localNoon(day));
      const readings = getLeyningOnDate(hd, L.israel, true) as any[];
      for (const r of readings) {
        const parshaNum = Array.isArray(r.parshaNum) ? r.parshaNum[0] : r.parshaNum;
        await c.query(
          `INSERT INTO torah.hebcal_leyning
             (read_date, is_israel, name_en, name_he, parsha_num, summary, fullkriyah, weekday, haftara, triennial, tri_year, raw)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
           ON CONFLICT (read_date, is_israel, name_en) DO UPDATE SET
             name_he = EXCLUDED.name_he, parsha_num = EXCLUDED.parsha_num, summary = EXCLUDED.summary,
             fullkriyah = EXCLUDED.fullkriyah, weekday = EXCLUDED.weekday, haftara = EXCLUDED.haftara, raw = EXCLUDED.raw`,
          [day, L.israel, r.name?.en, r.name?.he ?? null, parshaNum ?? null, r.summary ?? null, json(r.fullkriyah),
           json(r.weekday), r.haftara ?? null, null, null, json(r)],
        );
        n++;
      }
    }
  });
  log.info(`hebcal leyning ${from} → ${to}: ${n} lecturas`);
}
