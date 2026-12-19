import { log } from './log.js';

/** Registro de lo que no se pudo descargar en esta ejecución, para mostrarlo al final. */
const failures: { what: string; error: string }[] = [];

export function recordFailure(what: string, e: unknown) {
  const error = e instanceof Error ? e.message : String(e);
  failures.push({ what, error });
  log.error(`${what}: ${error}`);
}

/** Imprime el resumen final. Devuelve true si hubo fallas. */
export function reportFailures(): boolean {
  if (!failures.length) {
    log.info('sin fallas: todo lo pedido quedó guardado');
    return false;
  }
  log.error(`${failures.length} elemento(s) NO se guardaron. Vuelve a ejecutar el mismo comando para completarlos:`);
  for (const f of failures) console.error(`   - ${f.what}  (${f.error.slice(0, 120)})`);
  return true;
}
