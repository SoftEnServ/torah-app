/** Fechas 'YYYY-MM-DD' entre from y to (inclusive), sin problemas de zona horaria. */
export function* eachDay(from: string, to: string): Generator<string> {
  const d = new Date(`${from}T12:00:00Z`);
  const end = new Date(`${to}T12:00:00Z`);
  if (Number.isNaN(d.getTime()) || Number.isNaN(end.getTime())) throw new Error(`Fecha inválida: ${from} / ${to}`);
  while (d <= end) {
    yield d.toISOString().slice(0, 10);
    d.setUTCDate(d.getUTCDate() + 1);
  }
}

/** 'YYYY-MM-DD' → Date a mediodía local (evita saltos de día por zona horaria). */
export const localNoon = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d, 12);
};

export const isoDate = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
