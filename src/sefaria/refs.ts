/**
 * Convierte una referencia de Sefaria en posiciones comparables con torah.sefaria_segment.
 *
 *   'Genesis 1:1-2:3'                 → { node: '', start: [1,1], end: [2,3] }
 *   'Berakhot 2a:1-13a:15'            → { node: '', start: [3,1], end: [25,15] }   (2a = 3, 2b = 4, …)
 *   'Rashi on Genesis 1:1:2'          → { node: '', start: [1,1,2], end: [1,1,2] }
 *   'Mishneh Torah, Prayer 1:1-3'     → con book = 'Mishneh Torah, Prayer'
 *   'Abarbanel on Torah, Genesis 1:1' → con book = 'Abarbanel on Torah': { node: 'Genesis', … }
 *   'Genesis'                         → { node: '', start: null, end: null }  (el libro completo)
 *
 * Devuelve null si la referencia no empieza con el título del libro.
 */
export type ParsedRef = { node: string; start: number[] | null; end: number[] | null };

const SECTION = /^(\d+[ab]?)(?::(\d+[ab]?))*$/;

/** '2a' → 3, '2b' → 4, '17' → 17 (la numeración por hoja y cara del Talmud). */
function component(s: string): number {
  const m = s.match(/^(\d+)([ab])?$/);
  if (!m) return NaN;
  const n = Number(m[1]);
  return m[2] === 'a' ? 2 * n - 1 : m[2] === 'b' ? 2 * n : n;
}

const parts = (s: string) => s.split(':').map(component);

export function parseRef(ref: string, book: string): ParsedRef | null {
  const r = ref.trim();
  if (!r.startsWith(book)) return null;
  let rest = r.slice(book.length);
  if (rest === '') return { node: '', start: null, end: null };

  let node = '';
  if (rest.startsWith(', ')) {
    // Sección con nombre: todo hasta el último espacio antes de los números (si los hay).
    rest = rest.slice(2);
    const m = rest.match(/^(.*?)(?:\s+(\d+[ab]?(?::\d+[ab]?)*(?:-\d+[ab]?(?::\d+[ab]?)*)?))?$/);
    if (!m) return null;
    node = m[1];
    rest = m[2] ? ` ${m[2]}` : '';
    if (!rest) return { node, start: null, end: null };
  }
  if (!rest.startsWith(' ')) return null;
  const [a, b] = rest.trim().split('-');
  if (!SECTION.test(a) || (b !== undefined && !SECTION.test(b))) return null;

  const start = parts(a);
  // El final de un rango repite solo los últimos niveles: 'Genesis 1:1-3' termina en [1,3].
  const end = b === undefined ? [...start] : [...start.slice(0, start.length - parts(b).length), ...parts(b)];
  if ([...start, ...end].some(Number.isNaN)) return null;
  return { node, start, end };
}

/** Formato de arreglo de PostgreSQL: [1,2] → '{1,2}'. */
export const pgArray = (a: number[] | null) => (a ? `{${a.join(',')}}` : null);
