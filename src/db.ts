import pg from 'pg';
import { config } from './config.js';

// Devolver columnas date como texto 'YYYY-MM-DD' (sin conversión de zona horaria).
pg.types.setTypeParser(1082, (v) => v);

export const pool = new pg.Pool({ connectionString: config.db.connectionString, max: 4 });

export async function closeDb() {
  await pool.end();
}

/** Ejecuta fn dentro de una transacción. */
export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

export const json = (v: unknown) => (v === undefined ? null : JSON.stringify(v));
