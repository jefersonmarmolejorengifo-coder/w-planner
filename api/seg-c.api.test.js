// Seguridad C: retros, correo, topes por dueño y cortes del modelo (contrato, puntos 3, 7 y 9). Sin red.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fakeDb, fakeRes, req, redFalsa } from '../supabase/tests/dobles.js';

const h = vi.hoisted(() => ({ db: null }));
vi.mock('./_auth.js', async (orig) => ({
  ...(await orig()),
  getAuthenticatedUser: async () => ({ id: 'u1', email: 'owner@qa.test' }),
  assertProjectAccess: async (_s, _u, projectId) => ({ project: { id: Number(projectId) || 1, name: 'P', owner_id: 'u1' } }),
  assertProjectCanUseIa: async () => {},
  createSupabase: () => h.db,
  createAdminClient: () => h.db,
}));

const { default: openRetro } = await import('./open-retro.js');
const { default: weekly } = await import('./generate-report.js');
const { default: monthly } = await import('./generate-monthly-report.js');
const { default: scrum } = await import('./generate-scrum-report.js');
const { default: evolution } = await import('./generate-evolution.js');
const { default: chat } = await import('./chat-stream.js');

beforeEach(() => {
  for (const [k, v] of [['ANTHROPIC_API_KEY', 'doble'], ['CRON_SECRET', 'secreto-cron-doble'], ['RESEND_API_KEY', 'doble'],
    ['REPORT_FROM_EMAIL', 'no-responder@qa.test'], ['SUPABASE_URL', 'http://db.doble'], ['SUPABASE_SERVICE_ROLE_KEY', '']]) vi.stubEnv(k, v);
  for (const m of ['log', 'warn', 'error']) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const limites = () => h.db.ops.filter((o) => o.rpc === 'check_rate_limit').map((o) => o.args);

describe('open-retro (B-3)', () => {
  const abrir = async ({ plan = true, nombre = 'S', miembros = 1, headers = { authorization: 'Bearer t' } } = {}) => {
    const gente = Array.from({ length: miembros }, (_, i) => ({ name: `p${i}`, email: `p${i}@qa.test` }));
    h.db = fakeDb((op) => {
      if (op.rpc === 'check_rate_limit') return { data: true };
      if (op.rpc === 'project_has_feature') return { data: plan };
      if (op.table === 'sprints') return { data: { id: 3, project_id: 1, name: nombre } };
      if (op.table === 'sprint_retro_periods') return { data: { id: 5, notifications_sent: false, metadata: {} } };
      if (op.table === 'tasks') return { data: gente.map((g) => ({ responsible: g.name })) };
      if (op.table === 'project_members') return { data: gente };
      return undefined;
    });
    const red = redFalsa(vi, [['api.resend.com', () => ({ id: 'x' })]]);
    const res = fakeRes();
    await openRetro(req({ sprintId: 3 }, headers), res);
    return { res, envios: red.mock.calls.map(([, o]) => JSON.parse(o.body)) };
  };

  it('sin team_pulse: 402, sin abrir ni enviar', async () => {
    const { res, envios } = await abrir({ plan: false });
    expect(res.statusCode).toBe(402);
    expect(envios).toEqual([]);
    expect(h.db.ops.some((o) => o.op === 'upsert')).toBe(false);
  });

  it('como mucho 50 destinatarios en total', async () => {
    const { envios } = await abrir({ miembros: 130 });
    expect(envios).toHaveLength(1);
    expect(envios[0].to).toHaveLength(50);
  });

  it('el nombre del sprint va recortado y sin saltos en el asunto, y escapado en el cuerpo', async () => {
    const { envios } = await abrir({ nombre: `Hola\r\nBcc: a@mal.test <a href="http://mal.test">"entra"</a> ${'😀'.repeat(200)}` });
    const [{ subject, html }] = envios;
    expect(subject).not.toMatch(/[\r\n<>]/);
    expect([...subject.replace('Retro pendiente · ', '')].length).toBeLessThanOrEqual(60);
    expect(html).not.toContain('<a href="http://mal.test"');
  });
});

describe('informes manuales: tope diario por dueño (B-7)', () => {
  const RUTAS = [['gen-report', weekly, { weekStart: '2026-12-01', weekEnd: '2026-12-07' }],
    ['gen-monthly', monthly, { monthStart: '2026-11-01', monthEnd: '2026-11-30' }],
    ['gen-scrum', scrum, { weekStart: '2026-12-01', weekEnd: '2026-12-07' }]];
  const pedir = async (handler, body, dia) => {
    h.db = fakeDb((op) => {
      if (op.rpc === 'check_rate_limit') return { data: !(dia === false && op.args.p_key.includes(':dia:')) };
      return { data: null };
    });
    redFalsa(vi, []);
    return handler(new Request('http://localhost/api', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' }, body: JSON.stringify(body) }));
  };

  it.each(RUTAS)('%s: la clave no depende del tablero; 50 al día; excedido responde 429', async (prefijo, handler, fechas) => {
    const claves = [];
    for (const projectId of [1, 999]) {
      await pedir(handler, { projectId, ...fechas });
      claves.push(limites().find((l) => l.p_window_seconds === 86400));
    }
    expect(claves[0]).toEqual({ p_key: `${prefijo}:dia:u1`, p_max: 50, p_window_seconds: 86400 });
    expect(claves[1]).toEqual(claves[0]);
    const res = await pedir(handler, { projectId: 7, ...fechas }, false);
    expect(res.status).toBe(429);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('cortes antes de la primera respuesta (B-12)', () => {
  const corte = async (handler, body, extra = () => undefined) => {
    h.db = fakeDb((op) => {
      const propio = extra(op);
      if (propio !== undefined) return propio;
      if (op.rpc === 'check_rate_limit') return { data: true };
      if (op.rpc === 'project_chat_consume_quota') return { data: { allowed: true } };
      if (op.rpc === 'reservar_evolucion') return { data: { can_generate: true, reserva: 'res-1' } };
      if (op.rpc) return { data: true };
      if (op.table === 'projects') return { data: { id: 1, name: 'P', owner_id: 'u1' } };
      if (op.table === 'chat_sessions') return { data: { id: 1, project_id: 1 } };
      return { data: [] };
    });
    const control = new AbortController();
    vi.stubGlobal('fetch', vi.fn(async () => { control.abort(); throw new DOMException('cancelado', 'AbortError'); }));
    return handler(new Request('http://localhost/api', { method: 'POST', signal: control.signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' }, body: JSON.stringify(body) }));
  };
  const rpcs = (n) => h.db.ops.filter((o) => o.rpc === n);
  const usos = () => h.db.ops.filter((o) => o.table === 'uso_ia' && o.op === 'insert').map((o) => o.payload);

  it('chat: cuenta para el límite por hora y devuelve el cupo del mes', async () => {
    await corte(chat, { projectId: 1, userMessage: 'hola' });
    expect(limites()).toContainEqual({ p_key: 'chat-hora:u1', p_max: 60, p_window_seconds: 3600 });
    expect(rpcs('project_chat_release_quota')).toHaveLength(1);
    expect(usos()).toMatchObject([{ estado: 'fallido', detalle: 'cancelado antes de la primera respuesta' }]);
  });

  it('evolutivo: cuenta por hora y en los fallos del día, y devuelve el turno', async () => {
    const body = { projectId: 1, periodStart: '2026-10-01', periodEnd: '2026-12-01' };
    await corte(evolution, body);
    expect(limites()).toContainEqual({ p_key: 'gen-evolution:u1', p_max: 20, p_window_seconds: 3600 });
    expect(rpcs('liberar_evolucion')).toHaveLength(1);
    expect(usos()).toMatchObject([{ estado: 'fallido', detalle: 'cancelado antes de la primera respuesta' }]);

    // Tres cortes así en el día: el cuarto no llega al modelo.
    const previo = { detalle: 'cancelado antes de la primera respuesta', tokens_input: null, creado_en: new Date().toISOString() };
    const res = await corte(evolution, body, (op) => (op.table === 'uso_ia' && op.op === 'select' ? { data: [previo, previo, previo] } : undefined));
    expect(res.status).toBe(429);
    expect(fetch).not.toHaveBeenCalled();
    expect(rpcs('reservar_evolucion')).toEqual([]);
  });
});
