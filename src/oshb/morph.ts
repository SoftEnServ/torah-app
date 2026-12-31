/**
 * Decodifica los códigos de morfología de OSHB (p.ej. "HR/Ncfsa", "HVqp3ms") a una descripción legible.
 *   H/A = hebreo/arameo; cada parte separada por '/' es un morfema (prefijo, palabra, sufijo).
 * Referencia: https://hb.openscriptures.org/parsing/HebrewMorphologyCodes.html
 * Si un código no se reconoce, se deja tal cual entre corchetes, para no inventar.
 */

const POS: Record<string, string> = {
  A: 'adjective', C: 'conjunction', D: 'adverb', N: 'noun', P: 'pronoun',
  R: 'preposition', S: 'suffix', T: 'particle', V: 'verb',
};
const GENDER: Record<string, string> = { m: 'masculine', f: 'feminine', b: 'common', c: 'common' };
const NUMBER: Record<string, string> = { s: 'singular', p: 'plural', d: 'dual' };
const STATE: Record<string, string> = { a: 'absolute', c: 'construct', d: 'determined' };
const PERSON: Record<string, string> = { '1': '1st', '2': '2nd', '3': '3rd' };

const STEM_HE: Record<string, string> = {
  q: 'qal', N: 'niphal', p: 'piel', P: 'pual', h: 'hiphil', H: 'hophal', t: 'hithpael', o: 'polel',
  O: 'polal', r: 'hithpolel', m: 'poel', M: 'poal', k: 'palel', K: 'pulal', Q: 'qal passive',
  l: 'pilpel', L: 'polpal', f: 'hithpalpel', D: 'nithpael', j: 'pealal', i: 'pilel', u: 'hothpaal',
  c: 'tiphil', v: 'hishtaphel', w: 'nithpalel', y: 'nithpoel', z: 'hithpoel',
};
const STEM_AR: Record<string, string> = {
  q: 'peal', Q: 'peil', u: 'hithpeel', p: 'pael', P: 'ithpaal', M: 'hithpaal', a: 'aphel',
  h: 'haphel', s: 'saphel', e: 'shaphel', H: 'hophal', i: 'ithpeel', t: 'hishtaphel',
  v: 'ishtaphel', w: 'hithaphel', o: 'polel', z: 'ithpoel', r: 'hithpolel', f: 'hithpalpel',
  b: 'hephal', c: 'tiphel', m: 'poel', l: 'palpel', L: 'ithpalpel', O: 'ithpolel', G: 'ittaphal',
};
const CONJ: Record<string, string> = {
  p: 'perfect', q: 'sequential perfect', i: 'imperfect', w: 'sequential imperfect',
  h: 'cohortative', j: 'jussive', v: 'imperative', r: 'active participle',
  s: 'passive participle', a: 'infinitive absolute', c: 'infinitive construct',
};
const ADJ: Record<string, string> = { a: '', c: 'cardinal number', g: 'gentilic', o: 'ordinal number' };
const NOUN: Record<string, string> = { c: '', g: 'gentilic', p: 'proper name', x: '' };
const PRON: Record<string, string> = { d: 'demonstrative', f: 'indefinite', i: 'interrogative', p: 'personal', r: 'relative' };
const SUFX: Record<string, string> = { d: 'directional he', h: 'paragogic he', n: 'paragogic nun', p: 'pronominal' };
const PART: Record<string, string> = {
  a: 'affirmation', d: 'definite article', e: 'exhortation', i: 'interrogative', j: 'interjection',
  m: 'demonstrative', n: 'negative', o: 'direct object marker', r: 'relative',
};

/** p.ej. "3ms" → "3rd masculine singular" */
function pgn(s: string) {
  return [PERSON[s[0]], GENDER[s[1]], NUMBER[s[2]]].filter(Boolean).join(' ');
}
/** p.ej. "fsa" → "feminine singular absolute" */
function gns(s: string) {
  return [GENDER[s[0]], NUMBER[s[1]], STATE[s[2]]].filter(Boolean).join(' ');
}

function part(code: string, aramaic: boolean): string {
  const p = code[0];
  const t = code[1] ?? '';
  const rest = code.slice(2);
  const join = (...xs: (string | undefined)[]) => xs.filter(Boolean).join(' ');
  switch (p) {
    case 'C': case 'D': return POS[p];
    case 'R': return t === 'd' ? 'preposition + article' : 'preposition';
    case 'A': return join(ADJ[t] || 'adjective', gns(rest));
    case 'N':
      if (t === 'p') return join('proper name', rest === 'l' ? '(place)' : GENDER[rest]);
      return join('noun', NOUN[t], gns(rest));
    case 'P': return join(PRON[t] ?? '', 'pronoun', pgn(rest));
    case 'S': return t === 'p' ? join('suffix', pgn(rest)) : SUFX[t] ?? 'suffix';
    case 'T': return PART[t] ?? 'particle';
    case 'V': {
      const stem = (aramaic ? STEM_AR : STEM_HE)[t];
      const form = CONJ[code[2]];
      const tail = code.slice(3);
      const det = 'rs'.includes(code[2]) ? gns(tail) : 'ac'.includes(code[2]) ? '' : pgn(tail);
      if (!stem || !form) return `verb [${code}]`;
      return join('verb', stem, form, det);
    }
    default: return `[${code}]`;
  }
}

export function describeMorph(morph: string | null | undefined): string | null {
  if (!morph) return null;
  const aramaic = morph[0] === 'A';
  return morph
    .slice(1)
    .split('/')
    .map((c) => (c ? part(c, aramaic) : ''))
    .filter(Boolean)
    .join(' + ');
}

/** Significado de las letras de prefijo del lema OSHB ("b/7225" → b = "in"). */
export const PREFIX_GLOSS: Record<string, string> = {
  b: 'in', c: 'and', d: 'the', i: '(question)', k: 'like', l: 'to', m: 'from', s: 'that',
};
