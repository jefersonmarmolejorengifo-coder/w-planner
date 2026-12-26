// Seguridad B: cron, cortes del modelo, cupos y turnos de la IA (contrato, puntos 2, 3, 6, 7 y 9). Sin red.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fakeDb, fakeRes, req, redFalsa } from '../supabase/tests/dobles.js';

const h = vi.hoisted(() => ({ db: null, planes: [] }));
vi.mock('./_auth.js', async (orig) => ({
  ...(await orig()),
  getAuthenticatedUser: async () => ({ id: 'u1' }),
  assertProjectAccess: async () => ({ project: { id: 1, name: 'P', owner_id: 'u1' } }),
  assertProjectCanUseIa: async (_s, p) => { h.planes.push(p); if (h.sinPlan) throw Object.assign(new Error('sin plan'), { status: 402 }); },
  createSupabase: () => h.db,
  createAdminClient: () => h.db,
}));

const { default: cron } = await import('./cron.js');
const { default: weekly } = await import('./generate-report.js');
const { default: monthly } = await import('./generate-monthly-report.js');
const { handler: scrum } = await import('./generate-scrum-report.js');
const { default: evolution } = await import('./generate-evolution.js');
const { default: saveEvolution } = await import('./save-evolution.js');
const { default: chat } = await import('./chat-stream.js');
const { PIE_IA } = await import('./_email.js');
const { embedUsageComment } = await import('../src/aiModels.js');

const sse = (e) => `data: ${JSON.stringify(e)}\n`;
const start = sse({ type: 'message_start', message: { usage: { input_tokens: 10 } } });
const texto = (t) => sse({ type: 'content_block_delta', delta: { type: 'text_delta', text: t } });
const stop = (r) => sse({ type: 'message_delta', delta: { stop_reason: r }, usage: { output_tokens: 5 } });
const flujo = (partes) => () => new Response(partes.join(''), { status: 200 });

let cfg;
function base(extra = () => undefined) {
  h.db = fakeDb((op) => {
    const propio = extra(op);
    if (propio !== undefined) return propio;
    if (op.rpc === 'check_rate_limit') return { data: cfg.limite };
    if (op.rpc === 'project_chat_consume_quota') return { data: { allowed: true } };
    if (op.rpc) return { data: true };
    if (op.table === 'projects') return { data: { id: 1, name: 'P', owner_id: 'u1' } };
    if (op.table === 'chat_sessions') return { data: { id: 1, project_id: 1 } };
    return { data: [] };
  });
  return h.db;
}
const rpcs = (n) => h.db.ops.filter((o) => o.rpc === n);
const escrituras = (tabla, tipo) => h.db.ops.filter((o) => o.table === tabla && o.op === tipo).map((o) => o.payload);

beforeEach(() => {
  cfg = { limite: true };
  h.planes = [];
  h.sinPlan = false;
  vi.stubEnv('ANTHROPIC_API_KEY', 'doble');
  vi.stubEnv('CRON_SECRET', 'secreto-cron-doble');
  vi.stubEnv('RESEND_API_KEY', 'doble');
  vi.stubEnv('REPORT_FROM_EMAIL', 'no-responder@qa.test');
  vi.stubEnv('APP_BASE_URL', 'http://app.doble');
  vi.stubEnv('SUPABASE_URL', 'http://db.doble');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '');
  for (const m of ['log', 'warn', 'error']) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const pedir = (handler, body, headers = { Authorization: 'Bearer t' }, signal) => handler(new Request('http://localhost/api', {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), signal,
}));
const RUTAS = [
  ['semanal', weekly, { projectId: 1, weekStart: '2026-12-01', weekEnd: '2026-12-07' }],
  ['mensual', monthly, { projectId: 1, monthStart: '2026-11-01', monthEnd: '2026-11-30' }],
  ['scrum', scrum, { projectId: 1, weekStart: '2026-12-01', weekEnd: '2026-12-07' }],
  ['evolutivo', evolution, { projectId: 1, periodStart: '2026-10-01', periodEnd: '2026-12-01' }],
  ['chat', chat, { projectId: 1, userMessage: 'hola' }],
];

describe.each(RUTAS)('%s: límites y plan', (nombre, handler, body) => {
  it('límite no consultable: 503 sin llamar al modelo', async () => {
    base((op) => (op.rpc === 'check_rate_limit' ? { error: { message: 'sin base' } } : undefined));
    const red = redFalsa(vi, []);
    expect((await pedir(handler, body)).status).toBe(503);
    expect(red).not.toHaveBeenCalled();
  });

  it('llamada interna del cron con el plan vencido: no llama al modelo', async () => {
    if (nombre === 'chat' || nombre === 'evolutivo') return; // no tienen vía interna del cron
    base();
    h.sinPlan = true;
    const red = redFalsa(vi, []);
    expect((await pedir(handler, body, { 'x-cron-secret': 'secreto-cron-doble' })).status).toBe(402);
    expect(h.planes).toEqual([1]);
    expect(red).not.toHaveBeenCalled();
  });
});

describe('evolutivo: turno reservado (S8)', () => {
  const turno = { can_generate: true, reserva: 'res-1' };
  const body = RUTAS[3][2];
  const conTurno = (t = turno) => base((op) => (op.rpc === 'reservar_evolucion' ? { data: t } : undefined));

  it('reserva antes del modelo y consume la suya al terminar', async () => {
    conTurno();
    let alLlamar;
    redFalsa(vi, [['anthropic', () => { alLlamar = rpcs('reservar_evolucion').length; return flujo([start, texto('<p>x</p>'), stop('end_turn')])(); }]]);
    await (await pedir(evolution, body)).text();
    expect(alLlamar).toBe(1);
    expect(rpcs('consumir_evolucion').map((o) => o.args.p_reserva)).toEqual(['res-1']);
    expect(rpcs('liberar_evolucion')).toEqual([]);
  });

  it.each([['el modelo responde 500', () => new Response('{}', { status: 500 })],
    ['se corta sin stop_reason', flujo([start, texto('<p>x')])], ['falla la red', () => { throw new Error('red'); }]])(
    '%s: libera la suya', async (_n, resp) => {
      conTurno();
      redFalsa(vi, [['anthropic', resp]]);
      const r = await pedir(evolution, body);
      await r.text().catch(() => {});
      expect(rpcs('liberar_evolucion').map((o) => o.args.p_reserva)).toEqual(['res-1']);
      expect(rpcs('consumir_evolucion')).toEqual([]);
      expect(escrituras('uso_ia', 'insert')).toMatchObject([{ estado: 'fallido', clase: 'evolucion' }]);
    });

  it('sin turno: 429 sin llamar al modelo', async () => {
    conTurno({ can_generate: false, days_remaining: 3 });
    const red = redFalsa(vi, []);
    expect((await pedir(evolution, body)).status).toBe(429);
    expect(red).not.toHaveBeenCalled();
  });

  it('save-evolution no cuenta otra vez y guarda la copia y el costo del servidor (B12)', async () => {
    base((op) => (op.table === 'uso_ia' ? { data: { html: '<p>srv</p>', modelo: 'm', tokens_input: 1, tokens_output: 2, cost_usd: 3 } } : undefined));
    const res = fakeRes();
    await saveEvolution(req({ ...body, html: '<p>navegador</p>', modelUsed: 'falso', costUsd: 99 }, { authorization: 'Bearer t' }), res);
    expect(res.statusCode).toBe(200);
    expect(escrituras('user_evolutions', 'upsert')[0]).toMatchObject({ html: '<p>srv</p>', model_used: 'm', cost_usd: 3 });
    expect(h.db.ops.filter((o) => /_evolucion$/.test(o.rpc || ''))).toEqual([]);
  });
});

describe('chat: cortes del modelo y cupo', () => {
  const body = RUTAS[4][2];
  const devueltos = () => rpcs('project_chat_release_quota').length;

  it('max_tokens sin texto: no devuelve el cupo y anota tokens y costo', async () => {
    base();
    redFalsa(vi, [['anthropic', flujo([start, stop('max_tokens')])]]);
    await expect((await pedir(chat, body)).text()).rejects.toThrow();
    expect(devueltos()).toBe(0);
    expect(escrituras('uso_ia', 'insert')).toMatchObject([{ estado: 'fallido', tokens_input: 10, tokens_output: 5 }]);
    expect(escrituras('uso_ia', 'insert')[0].cost_usd).toBeGreaterThan(0);
  });

  it('flujo sin stop_reason: es error, no éxito', async () => {
    base();
    redFalsa(vi, [['anthropic', flujo([start, texto('a medias')])]]);
    await expect((await pedir(chat, body)).text()).rejects.toThrow('se cortó');
  });

  it('el navegador se va: se corta la llamada al modelo y el cupo no vuelve', async () => {
    base();
    const cancelado = vi.fn();
    let senal;
    redFalsa(vi, [['anthropic', (_u, o) => {
      senal = o.signal;
      return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(start + texto('hola'))); }, cancel: cancelado }), { status: 200 });
    }]]);
    const navegador = new AbortController();
    const reader = (await pedir(chat, body, { Authorization: 'Bearer t' }, navegador.signal)).body.getReader();
    await reader.read();
    navegador.abort();
    expect(senal.aborted).toBe(true);
    await reader.cancel();
    expect(cancelado).toHaveBeenCalled();
    expect(devueltos()).toBe(0);
    expect(escrituras('uso_ia', 'insert')).toHaveLength(1);
  });

  it('el turno rechazado no se reenvía en el historial', async () => {
    let enviados;
    base();
    redFalsa(vi, [['anthropic', flujo([start, stop('refusal')])]]);
    await (await pedir(chat, body)).text();
    const aviso = escrituras('chat_messages', 'insert').at(-1).content;
    base((op) => (op.table === 'chat_messages' && op.op === 'select' ? { data: [
      { role: 'assistant', content: aviso }, { role: 'user', content: 'pregunta vetada' },
      { role: 'assistant', content: 'bien' }, { role: 'user', content: 'antes' }] } : undefined));
    redFalsa(vi, [['anthropic', (_u, o) => { enviados = JSON.parse(o.body).messages; return flujo([start, texto('ok'), stop('end_turn')])(); }]]);
    await (await pedir(chat, body)).text();
    expect(enviados.map((m) => m.content)).toEqual(['antes', 'bien', 'hola']);
  });
});

describe('cron (S3, S5)', () => {
  const config = { id: 7, project_id: 1, report_type: 'weekly_po', recipients: ['a@qa.test'], enabled: true,
    schedule: { send_day: 'monday', hour: 8 }, last_sent: null };
  let plan;
  let cupo;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-21T13:05:00Z')); // lunes 8:05 en Colombia
    plan = { data: true };
    cupo = { data: { permitido: true, id: 44 } };
  });
  const correr = async (respuestaInforme) => {
    base((op) => {
      if (op.table === 'report_configs') return op.op === 'select' ? { data: [config] } : { data: [{ id: 7 }] };
      if (op.rpc === 'user_can_use_ia_on_project') return plan;
      if (op.rpc === 'reservar_informe') return cupo;
      if (op.rpc === 'retros_pendientes') return { data: [{ sprint_id: 3, motivo: 'sprint_closed' }] };
      if (op.table === '_keepalive') return { data: { pinged_at: new Date().toISOString() } };
      return undefined;
    });
    const red = redFalsa(vi, [
      ['/api/generate-report', () => new Response(respuestaInforme ?? '<p>x</p><!-- nada -->', { status: 200, headers: { 'content-type': 'text/html' } })],
      ['/api/open-retro', () => ({ ok: true })],
      ['api.resend.com', () => ({ id: 'x' })],
    ]);
    const res = fakeRes();
    await cron(req({}, { authorization: 'Bearer secreto-cron-doble' }, 'GET'), res);
    return { res, red, urls: red.mock.calls.map(([u]) => String(u)) };
  };
  const marcas = () => h.db.ops.filter((o) => o.table === 'report_configs' && o.op === 'update');

  it.each([['falla la comprobación del plan', () => { plan = { error: { message: 'x' } }; }, 1],
    ['sin plan', () => { plan = { data: false }; }, 0],
    ['falla la comprobación del tope', () => { cupo = { error: { message: 'x' } }; }, 1],
    ['tope alcanzado', () => { cupo = { data: { permitido: false, motivo: 'tope_diario' } }; }, 0]])(
    '%s: ni genera ni marca enviado', async (_n, preparar, fallos) => {
      preparar();
      const { urls } = await correr();
      expect(urls.filter((u) => u.includes('generate') || u.includes('resend'))).toEqual([]);
      expect(marcas()).toEqual([]);
      expect(escrituras('report_history', 'insert').filter((f) => f.status === 'failed')).toHaveLength(fallos);
    });

  it.each([['sin el marcador de fin', '<p>a medias</p>'], ['vacío', '']])('informe %s: no se envía y se suelta la ocurrencia', async (_n, raw) => {
    const { urls } = await correr(raw);
    expect(urls.filter((u) => u.includes('resend'))).toEqual([]);
    expect(marcas()).toHaveLength(2); // reservar y liberar
    expect(escrituras('uso_ia', 'update')).toMatchObject([{ estado: 'fallido' }]);
  });

  it('el informe programado sale y se archiva con el pie de IA, una sola vez', async () => {
    const { red } = await correr('<!doctype html><html><body><p>semanal</p></body></html>' + embedUsageComment({ model: 'm' }));
    const correo = red.mock.calls.find(([u]) => String(u).includes('resend'));
    for (const salida of [JSON.parse(correo[1].body).html, escrituras('report_history', 'insert')[0].html]) {
      expect(salida).toContain('semanal');
      expect(salida.split(PIE_IA)).toHaveLength(2);
    }
  });

  it('los informes salen antes que las retros', async () => {
    const { urls } = await correr();
    const i = urls.findIndex((u) => u.includes('generate-report'));
    expect(i).toBeGreaterThanOrEqual(0);
    expect(urls.findIndex((u) => u.includes('open-retro'))).toBeGreaterThan(i);
  });

  it('secreto de otra longitud: 401', async () => {
    base();
    const res = fakeRes();
    await cron(req({}, { authorization: 'Bearer x' }, 'GET'), res);
    expect(res.statusCode).toBe(401);
  });
});
