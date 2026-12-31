/**
 * Transliteración con pronunciación sefaradí, generada desde el niqud (biblioteca hebrew-transliteration).
 *   en: ח = ch, כ sin dagesh = kh   (bereshit, choshekh, barukh)
 *   es: ח = j,  כ sin dagesh = j    (bereshit, joshej, baruj)
 * Álef y áyin se marcan con apóstrofo solo entre dos vocales (ve'et, yisra'el, ya'akov); en el resto no se escriben
 * (bereshit, vayomer, elohim).
 * El Nombre (יהוה) se translitera como se lee: Adonai (o Elohim, según su vocalización).
 * Es automática: acierta casi siempre, pero casos como kamatz katan o la shvá conviene revisarlos a mano.
 */
import { transliterate } from 'hebrew-transliteration';
import { brillSimple } from 'hebrew-transliteration/schemas';

const sephardi = {
  ...brillSimple,
  VOCAL_SHEVA: 'e', HATAF_SEGOL: 'e', HATAF_PATAH: 'a', HATAF_QAMATS: 'o',
  TSERE_YOD: 'e', ALEF: "'", AYIN: "'", QOF: 'k',
  DAGESH_CHAZAQ: false,
  DIVINE_NAME: 'Adonai', DIVINE_NAME_ELOHIM: 'Elohim',
};
const schemas = {
  en: { ...sephardi, HET: 'ch', KAF: 'kh', FINAL_KAF: 'kh' },
  es: { ...sephardi, HET: 'j', KAF: 'j', FINAL_KAF: 'j' },
};

const VOWEL = /[aeiou]/i;

export function translit(word: string, lang: 'en' | 'es'): string | null {
  const w = word.replace(/\//g, '').replace(/[\u05C4\u05C5]/g, ''); // sin separadores de morfemas ni puntos extraordinarios
  if (!/[\u05B0-\u05BC\u05C1\u05C2\u05C7]/.test(w)) return null; // sin niqud no hay base para transliterar
  try {
    // La biblioteca a veces deja una vocal larga marcada (hamayīm) cuando la palabra no trae acento: se quita.
    return transliterate(w, schemas[lang])
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC')
      .replace(/'/g, (_m, i: number, s: string) => (VOWEL.test(s[i - 1] ?? '') && VOWEL.test(s[i + 1] ?? '') ? "'" : ''));
  } catch {
    return null;
  }
}
