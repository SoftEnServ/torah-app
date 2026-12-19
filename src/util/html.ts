const NAMED: Record<string, string> = {
  nbsp: '\u00A0', thinsp: '\u2009', ensp: '\u2002', emsp: '\u2003', zwj: '\u200D', zwnj: '\u200C',
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", mdash: '—', ndash: '–', hellip: '…',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
};

/**
 * Limpia el texto que entrega Sefaria: convierte entidades HTML (&nbsp; &thinsp; &#1470; …) en caracteres
 * reales y quita etiquetas HTML que pudieran quedar. Conserva las marcas {פ} y {ס} (fin de sección).
 */
export function cleanText(s: string): string {
  return s
    .replace(/<[^>]+>/g, '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n) => NAMED[n.toLowerCase()] ?? m)
    .trim();
}
