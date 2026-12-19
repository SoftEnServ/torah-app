import { config } from '../config.js';
import { tx, json } from '../db.js';
import { recordFailure } from '../failures.js';
import { log } from '../log.js';
import { sefariaGet } from './client.js';
import { eachDay } from '../util/dates.js';

type CalItem = {
  title: { en: string; he?: string };
  displayValue?: { en?: string; he?: string };
  url?: string;
  ref?: string;
  heRef?: string;
  order?: number;
  category?: string;
  extraDetails?: { aliyot?: string[] };
  description?: unknown;
};

/** GET /api/calendars para cada día del rango → torah.sefaria_calendar_item. */
export async function ingestSefariaCalendar(from: string, to: string) {
  const { diaspora, custom } = config.sefaria;
  for (const day of eachDay(from, to)) {
    const [year, month, d] = day.split('-').map(Number);
    try {
      const res = await sefariaGet<{ date: string; calendar_items: CalItem[] }>('/api/calendars', {
        diaspora: diaspora ? 1 : 0, custom, year, month, day: d, timezone: config.location.tzid,
      }, 'calendars');
      // Borrar e insertar en una sola transacción: si algo falla, el día queda como estaba.
      await tx(async (c) => {
      await c.query(
        `DELETE FROM torah.sefaria_calendar_item WHERE cal_date = $1 AND diaspora = $2 AND custom = $3`,
        [day, diaspora, custom],
      );
      for (const it of res.calendar_items ?? []) {
        await c.query(
          `INSERT INTO torah.sefaria_calendar_item
             (cal_date, diaspora, custom, title_en, title_he, display_en, display_he, ref, he_ref, url,
              category, sort_order, aliyot, description, raw)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
           ON CONFLICT (cal_date, diaspora, custom, title_en, ref) DO NOTHING`,
          [day, diaspora, custom, it.title?.en, it.title?.he ?? null, it.displayValue?.en ?? null,
           it.displayValue?.he ?? null, it.ref ?? null, it.heRef ?? null, it.url ?? null, it.category ?? null,
           it.order ?? null, it.extraDetails?.aliyot ?? null, json(it.description), json(it)],
        );
      }
      });
      log.info(`sefaria calendario ${day}: ${res.calendar_items?.length ?? 0} ítems`);
    } catch (e) {
      recordFailure(`sefaria:calendar ${day}`, e);
    }
  }
}
