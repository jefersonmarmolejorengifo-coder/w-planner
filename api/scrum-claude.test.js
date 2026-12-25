// Reporte Scrum con la API de Anthropic. Dobles de red y de base: ninguna llamada real.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fakeDb, fakeRes, req, redFalsa } from '../supabase/tests/dobles.js';

const h = vi.hoisted(() => ({ db: null }));
vi.mock('./_auth.js', async (orig) => ({
  ...(await orig()),
  getAuthenticatedUser: async () => ({ id: 'u1' }),
  assertProjectAccess: async () => ({ project: { id: 1, owner_id: 'u1' } }),
  assertProjectCanUseIa: async () => {},
  createSupabase: () => h.db,
  createAdminClient: () => h.db,
}));

const modulo = await import('./generate-scrum-report.js');
const { handler: scrum, config: configVercel, default: entrada } = modulo;
const { default: cron } = await import('./cron.js');

const HTML = '<!DOCTYPE html><html><body><p>Informe</p></body></html>';
const USO = { input_tokens: 1000, cache_creation_input_tokens: 2000, cache_read_input_tokens: 4000, output_tokens: 500 };
// (1000*0.10 + 2000*0.125 + 4000*0.01 + 500*0.50) / 1e6
const COSTO = 0.00064;
const bloque = (text) => ({ type: 'text', text });
const pensar = { type: 'thinking', thinking: 'razonando en secreto', signature: 's' };
const respuesta = (extra = {}) => ({ content: [bloque(HTML)], stop_reason: 'end_turn', usage: USO, ...extra });
const BODY = { projectId: 1, weekStart: '2026-12-16', weekEnd: '2026-12-23' };

function base(extra = () => undefined) {
  h.db = fakeDb((op) => {
    const propio = extra(op);
    if (propio !== undefined) return propio;
    if (op.rpc) return { data: true };
    if (op.table === 'projects') return { data: { owner_id: 'u1' } };
    if (op.table === 'tasks') return { data: [{ id: 9, title: 'Tarea QA', responsible: 'Ana', status: 'En proceso' }] };
    return { data: [] };
  });
}
const pedir = (headers = { Authorization: 'Bearer t' }) => scrum(new Request('http://localhost/api', {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(BODY),
}));
const usos = () => h.db.ops.filter((o) => o.table === 'uso_ia' && o.op === 'insert').map((o) => o.payload);
const modelo = (r) => redFalsa(vi, [['api.anthropic.com', typeof r === 'function' ? r : () => r]]);

beforeEach(() => {
  base();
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

describe('petición a Anthropic', () => {
  it('URL, cabeceras y cuerpo exactos (sin temperature, thinking ni fallbacks)', async () => {
    const red = modelo(respuesta());
    await pedir();
    expect(red).toHaveBeenCalledTimes(1);
    const [url, opts] = red.mock.calls[0];
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect(opts.method).toBe('POST');
    expect(opts.headers).toEqual({ 'Content-Type': 'application/json', 'x-api-key': 'doble', 'anthropic-version': '2023-06-01' });
    expect(opts.signal).toBeInstanceOf(AbortSignal);
    const cuerpo = JSON.parse(opts.body);
    expect(Object.keys(cuerpo).sort()).toEqual(['max_tokens', 'messages', 'model', 'output_config', 'system']);
    expect(cuerpo).toMatchObject({ model: 'claude-haiku-5-5', max_tokens: 16000, output_config: { effort: 'low' } });
    expect(cuerpo.system).toContain('Scrum Master');
    expect(cuerpo.messages).toHaveLength(1);
    expect(cuerpo.messages[0].role).toBe('user');
    expect(cuerpo.messages[0].content).toContain('Ana');
    expect(cuerpo.messages[0].content).toContain('<datos>');
  });
});

describe('respuesta del modelo', () => {
  it('normal: JSON con los mismos campos, costo calculado y copia en uso_ia', async () => {
    modelo(respuesta());
    const r = await pedir();
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j).toMatchObject({ html: HTML, plain_text: 'Informe', model: 'claude-haiku-5-5', tokens_input: 7000, tokens_output: 500, finish_reason: 'end_turn', truncated: false });
    expect(j.cost_usd).toBeCloseTo(COSTO, 10);
    expect(Object.keys(j).sort()).toEqual(['cost_usd', 'finish_reason', 'html', 'model', 'plain_text', 'tokens_input', 'tokens_output', 'truncated']);
    expect(usos()).toMatchObject([{ clase: 'informe:scrum', html: HTML, detalle: null, modelo: 'claude-haiku-5-5', tokens_input: 7000, tokens_output: 500, user_id: 'u1' }]);
    expect(usos()[0].cost_usd).toBeCloseTo(COSTO, 10);
  });

  it('bloque thinking antes y texto en dos bloques: une solo el texto', async () => {
    modelo(respuesta({ content: [pensar, bloque(HTML.slice(0, 20)), bloque(HTML.slice(20))] }));
    const j = await (await pedir()).json();
    expect(j.html).toBe(HTML);
  });

  it.each([
    ['cercas', '```html\n' + HTML + '\n```'],
    ['cercas y preámbulo', 'Aquí va:\n```html\n' + HTML + '\n```\n'],
  ])('HTML con %s: queda desde el doctype y sin la cerca', async (_n, texto) => {
    modelo(respuesta({ content: [bloque(texto)] }));
    expect((await (await pedir()).json()).html).toBe(HTML);
  });

  it('truncada con HTML: 200, truncated y marcada en la copia', async () => {
    modelo(respuesta({ stop_reason: 'max_tokens' }));
    const r = await pedir();
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ truncated: true, finish_reason: 'max_tokens' });
    expect(usos()).toMatchObject([{ detalle: 'truncado', html: HTML }]);
  });

  it.each([
    ['truncada sin texto (solo thinking)', { content: [pensar], stop_reason: 'max_tokens' }],
    ['refusal aunque traiga HTML', { stop_reason: 'refusal' }],
    ['sin stop_reason', { stop_reason: undefined }],
    ['stop_reason inesperado', { stop_reason: 'pause_turn' }],
    ['sin bloques de texto', { content: [] }],
    ['texto sin doctype', { content: [bloque('No puedo hacerlo')] }],
  ])('%s: 502, fallo con tokens y costo, sin copia', async (_n, extra) => {
    modelo(respuesta(extra));
    const r = await pedir();
    expect(r.status).toBe(502);
    expect(usos()).toHaveLength(1);
    expect(usos()[0]).toMatchObject({ estado: 'fallido', tokens_input: 7000, tokens_output: 500 });
    expect(usos()[0].cost_usd).toBeCloseTo(COSTO, 10);
    expect(usos()[0].html).toBeUndefined();
  });

  it('usage ausente: 200 con tokens y costo nulos', async () => {
    modelo(respuesta({ usage: undefined }));
    const r = await pedir();
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ tokens_input: null, tokens_output: null, cost_usd: null });
  });
});

describe('entrada en Vercel', () => {
  it('runtime Node y 90 s, por encima de los 55 s del modelo', () => {
    expect(configVercel).toEqual({ runtime: 'nodejs', maxDuration: 90 });
  });

  it('el export por defecto es { fetch: handler }', () => {
    expect(Object.keys(entrada)).toEqual(['fetch']);
    expect(entrada.fetch).toBe(modulo.handler);
  });
});

describe('corte del HTML tras el último </html>', () => {
  const DOS = '<!DOCTYPE html><html><body><pre><html></html></pre><p>Fin</p></body></html>';
  const CORTADO = '<!DOCTYPE html><html><body><p>Sin cerr';
  it.each([
    ['cerca y texto detrás', '```html\n' + HTML + '\n```\nEspero que sirva.', HTML],
    ['sin cerca y texto detrás', HTML + '\nEspero que sirva.', HTML],
    ['</HTML> en mayúsculas', '<!DOCTYPE html><HTML></HTML>\nextra', '<!DOCTYPE html><HTML></HTML>'],
    ['dos </html>: manda el último', DOS + '\n```\nextra', DOS],
    ['sin </html>, sin cerca', CORTADO, CORTADO],
    ['sin </html>, cerca de apertura y cierre', '```html\n' + CORTADO + '\n```', CORTADO],
  ])('%s', async (_n, texto, esperado) => {
    modelo(respuesta({ content: [bloque(texto)] }));
    expect((await (await pedir()).json()).html).toBe(esperado);
    expect(usos()[0].html).toBe(esperado);
  });
});

describe('fallos', () => {
  it('error HTTP: 502 sin filtrar el cuerpo del proveedor', async () => {
    modelo(() => new Response('detalle-interno-proveedor', { status: 529 }));
    const r = await pedir();
    expect(r.status).toBe(502);
    expect(await r.text()).not.toContain('detalle-interno-proveedor');
    expect(usos()).toMatchObject([{ estado: 'fallido', modelo: 'claude-haiku-5-5' }]);
    expect(usos()[0].detalle).toContain('529');
  });

  it('tiempo agotado: corta a los 55 s, 502 y queda registrado', async () => {
    const corte = new AbortController();
    const reloj = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(corte.signal);
    modelo((_u, opts) => new Promise((_ok, ko) => {
      opts.signal.addEventListener('abort', () => ko(new Error('tiempo agotado')));
      corte.abort();
    }));
    const r = await pedir();
    expect(r.status).toBe(502);
    expect(reloj).toHaveBeenCalledWith(55000);
    expect(usos()).toMatchObject([{ estado: 'fallido' }]);
    expect(usos()[0].detalle).toContain('tiempo agotado');
  }, 3000);

  it('sin ANTHROPIC_API_KEY: 503 con el mensaje de siempre, sin red, aunque haya clave de Google', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('GEMINI_API_KEY', 'doble');
    const red = redFalsa(vi, []);
    const r = await pedir();
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ error: 'El generador de reportes no está disponible. Intenta más tarde.' });
    expect(red).not.toHaveBeenCalled();
  });
});

describe('ruta que llama el cron', () => {
  const config = { id: 7, project_id: 1, report_type: 'scrum', recipients: ['a@qa.test'], enabled: true,
    schedule: { days: ['wednesday'], hour: 8 }, last_sent: null };

  async function correr(anthropic, correos = []) {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-23T13:05:00Z')); // miércoles 8:05 en Colombia
    base((op) => {
      if (op.table === 'report_configs') return op.op === 'select' ? { data: [config] } : { data: [{ id: 7 }] };
      if (op.rpc === 'reservar_informe') return { data: { permitido: true, id: 44 } };
      if (op.rpc === 'retros_pendientes') return { data: [] };
      if (op.table === '_keepalive') return { data: { pinged_at: new Date().toISOString() } };
      return undefined;
    });
    const red = redFalsa(vi, [
      ['/api/generate-scrum-report', (url, opts) => entrada.fetch(new Request(url, { method: 'POST', headers: opts.headers, body: opts.body }))],
      ['api.anthropic.com', anthropic],
      ['api.resend.com', (_u, opts) => { correos.push(JSON.parse(opts.body)); return { id: 'x' }; }],
    ]);
    await cron(req({}, { authorization: 'Bearer secreto-cron-doble' }, 'GET'), fakeRes());
    return red.mock.calls.map(([u]) => String(u));
  }
  const de = (tabla, tipo) => h.db.ops.filter((o) => o.table === tabla && o.op === tipo).map((o) => o.payload);

  it('genera, envía, archiva con costo y cierra el turno sin copia propia', async () => {
    const urls = await correr(() => respuesta());
    expect(urls.filter((u) => u.includes('api.resend.com'))).toHaveLength(1);
    expect(de('report_history', 'insert')).toMatchObject([{ status: 'sent', model_used: 'claude-haiku-5-5', tokens_input: 7000, tokens_output: 500 }]);
    expect(de('report_history', 'insert')[0].cost_usd).toBeCloseTo(COSTO, 10);
    expect(de('uso_ia', 'update')).toMatchObject([{ estado: 'ok', modelo: 'claude-haiku-5-5', tokens_input: 7000 }]);
    expect(usos()).toEqual([]);
  });

  it('el correo y el historial llevan el HTML cortado en el último </html>', async () => {
    const correos = [];
    await correr(() => respuesta({ content: [bloque('```html\n' + HTML + '\n```\nNota final del modelo')] }), correos);
    expect(correos).toHaveLength(1);
    expect(correos[0].html).toContain('<p>Informe</p>');
    for (const cuerpo of [correos[0].html, de('report_history', 'insert')[0].html]) {
      expect(cuerpo).not.toContain('```');
      expect(cuerpo).not.toContain('Nota final');
    }
  });

  it('el modelo rechaza: no sale correo y el turno queda fallido', async () => {
    const urls = await correr(() => respuesta({ stop_reason: 'refusal' }));
    expect(urls.some((u) => u.includes('api.resend.com'))).toBe(false);
    expect(de('uso_ia', 'update')).toMatchObject([{ estado: 'fallido' }]);
    expect(de('report_history', 'insert')).toMatchObject([{ status: 'failed' }]);
  });
});
