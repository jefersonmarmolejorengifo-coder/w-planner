// Seguridad D, C-6: todo corte del navegador después de llamar al modelo cuenta en el tope de 3 al día. Sin red.
// C-1 a C-5, C-7 y D4 necesitan el SQL real: supabase/tests/union_dic.sh.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fakeDb, redFalsa } from '../supabase/tests/dobles.js';

const h = vi.hoisted(() => ({ db: null }));
vi.mock('./_auth.js', async (orig) => ({
  ...(await orig()),
  getAuthenticatedUser: async () => ({ id: 'u1' }),
  assertProjectAccess: async () => ({ project: { id: 1, name: 'P', owner_id: 'u1' } }),
  assertProjectCanUseIa: async () => {},
  createSupabase: () => h.db,
  createAdminClient: () => h.db,
}));
const { default: evolution } = await import('./generate-evolution.js');

beforeEach(() => {
  vi.stubEnv('ANTHROPIC_API_KEY', 'doble');
  vi.stubEnv('SUPABASE_URL', 'http://db.doble');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '');
  for (const m of ['log', 'warn', 'error']) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const body = { projectId: 1, periodStart: '2026-10-01', periodEnd: '2026-12-01' };
const pedir = (signal) => evolution(new Request('http://localhost/api', {
  method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' }, body: JSON.stringify(body), signal,
}));

// El modelo responde con cabeceras y no manda ningún dato.
const mudo = (_u, opts) => new Response(new ReadableStream({
  start(c) { opts.signal?.addEventListener('abort', () => c.error(opts.signal.reason)); },
}), { status: 200 });

function base() {
  const fallidas = [];
  h.db = fakeDb((op) => {
    if (op.rpc === 'reservar_evolucion') return { data: { can_generate: true, reserva: 'res-1' } };
    if (op.rpc) return { data: true };
    if (op.table === 'uso_ia' && op.op === 'insert') { fallidas.push({ ...op.payload, creado_en: new Date().toISOString() }); return {}; }
    if (op.table === 'uso_ia' && op.op === 'select') return { data: fallidas };
    if (op.table === 'projects') return { data: { id: 1, name: 'P', owner_id: 'u1' } };
    return { data: [] };
  });
  return fallidas;
}

const CORTES = [
  ['se aborta la petición', async (r, navegador) => { navegador.abort(); await r.text().catch(() => {}); }],
  ['se cancela la respuesta', async (r) => { await r.body.cancel(); }],
];

describe('C-6: corte después de las cabeceras y antes del primer dato', () => {
  it.each(CORTES)('%s: cuenta, y el cuarto intento del día da 429 sin llamar al modelo', async (_n, cortar) => {
    const fallidas = base();
    const red = redFalsa(vi, [['anthropic', mudo]]);
    for (let i = 1; i <= 3; i++) {
      const navegador = new AbortController();
      const r = await pedir(navegador.signal);
      expect(r.status).toBe(200);
      await cortar(r, navegador);
      await vi.waitFor(() => expect(fallidas).toHaveLength(i));
    }
    expect((await pedir()).status).toBe(429);
    expect(red).toHaveBeenCalledTimes(3);
  });
});
