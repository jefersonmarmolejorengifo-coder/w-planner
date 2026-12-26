// api/ai-stream-response.test.js
//
// Respuestas de la IA en los 4 endpoints con streaming: una respuesta sin texto
// es un fallo, la última línea SSE sin "\n" se interpreta, un evento error
// cancela el lector y el chat devuelve el cupo. Sin red: fetch simulado; solo
// se reemplazan auth/Supabase, los handlers y su lectura SSE son los reales.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({ rpc: null, insert: null }));

// Cliente Supabase falso: cualquier cadena from().select().eq()... resuelve.
function fakeDb() {
  const query = (table) => {
    const data = ['chat_sessions', 'projects'].includes(table) ? { id: 1, name: 'P' } : [];
    const q = new Proxy({}, {
      get(_, prop) {
        if (prop === 'then') return (ok, ko) => Promise.resolve({ data, error: null }).then(ok, ko);
        if (prop === 'insert') return (row) => h.insert(table, row) ?? q;
        return () => q;
      },
    });
    return q;
  };
  const rpc = (name, params) => {
    h.rpc(name, params);
    const data = name === 'project_chat_consume_quota' ? { allowed: true }
      : name === 'can_generate_evolution' ? { can_generate: true }
      : true;
    const p = Promise.resolve({ data, error: null });
    p.single = () => p;
    return p;
  };
  return { from: query, rpc };
}

vi.mock('./_auth.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getAuthenticatedUser: async () => ({ id: 'u1' }),
  assertProjectAccess: async () => ({ project: { id: 1, name: 'P' } }),
  assertProjectCanUseIa: async () => {},
  enforceRateLimit: async () => {},
  createSupabase: () => fakeDb(),
  createAdminClient: () => fakeDb(),
}));

const { default: weekly } = await import('./generate-report.js');
const { default: monthly } = await import('./generate-monthly-report.js');
const { default: evolution } = await import('./generate-evolution.js');
const { default: chat } = await import('./chat-stream.js');

const sse = (evt) => `data: ${JSON.stringify(evt)}\n`;
const start = sse({ type: 'message_start', message: { usage: { input_tokens: 10 } } });
const text = (t) => sse({ type: 'content_block_delta', delta: { type: 'text_delta', text: t } });
const thinking = sse({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'pienso' } });
const stop = (reason) => sse({ type: 'message_delta', delta: { stop_reason: reason }, usage: { output_tokens: 5 } });
const error = sse({ type: 'error', error: { message: 'Overloaded' } });
const noNewline = (line) => line.slice(0, -1);

let cancel;
let push;
let close;
// open: el proveedor no cierra el flujo, así se puede observar reader.cancel().
function provider(parts, { open = false } = {}) {
  const enc = new TextEncoder();
  cancel = vi.fn();
  const body = new ReadableStream({
    start(c) {
      push = (part) => c.enqueue(enc.encode(part));
      close = () => c.close();
      for (const p of parts) c.enqueue(enc.encode(p));
      if (!open) c.close();
    },
    cancel,
  });
  vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200 })));
}

const call = (handler, body) => handler(new Request('http://localhost/api', {
  method: 'POST',
  headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
}));

// Lecturas pedidas ANTES de que llegue nada: controller.error() descarta lo
// encolado sin leer, así que solo un lector ya esperando ve lo que se envió.
async function readEager(res, parts) {
  const reader = res.body.getReader();
  const reads = [reader.read(), reader.read(), reader.read()];
  for (const p of parts) push(p);
  close();
  const dec = new TextDecoder();
  return (await Promise.allSettled(reads)).map((r) => (
    r.status === 'rejected' ? { error: r.reason.message } : { value: dec.decode(r.value.value) }
  ));
}

const releases = () => h.rpc.mock.calls.filter(([n]) => n === 'project_chat_release_quota').length;
const assistantRows = () => h.insert.mock.calls.filter(([, r]) => r.role === 'assistant').map(([, r]) => r);

beforeEach(() => {
  h.rpc = vi.fn();
  h.insert = vi.fn();
  vi.stubEnv('ANTHROPIC_API_KEY', 'clave-de-prueba');
  vi.stubEnv('CRON_SECRET', '');
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const REPORTS = [
  ['generate-report', weekly, { projectId: 1, weekStart: '2026-01-01', weekEnd: '2026-01-07' }],
  ['generate-monthly-report', monthly, { projectId: 1, monthStart: '2026-01-01', monthEnd: '2026-01-31' }],
  ['generate-evolution', evolution, { projectId: 1, periodStart: '2026-01-01', periodEnd: '2026-03-01' }],
];
const FAIL = 'La IA no pudo generar el informe.';

describe.each(REPORTS)('%s: flujo de la IA', (_, handler, body) => {
  const run = async (parts, opts) => {
    provider(parts, opts);
    const res = await call(handler, body);
    expect(res.status).toBe(200);
    return res;
  };

  it('respuesta normal: entrega el texto y el marcador de uso, sin truncado', async () => {
    const out = await (await run([start, thinking, text('<p>ho'), text('la</p>'), stop('end_turn')])).text();
    expect(out.startsWith('<p>hola</p>')).toBe(true);
    expect(out).toContain('WPLANNER_USAGE');
    expect(out).toContain('"tokens_output":5');
    expect(out).not.toContain('WPLANNER_TRUNCATED');
  });

  it('max_tokens con texto: conserva el marcador de truncado', async () => {
    const out = await (await run([text('parcial'), stop('max_tokens')])).text();
    expect(out).toContain('parcial');
    expect(out).toContain('WPLANNER_TRUNCATED');
  });

  it.each([
    ['solo razonamiento', [start, thinking, stop('max_tokens')]],
    ['texto solo de espacios', [start, text('  '), text('\n\t'), stop('end_turn')]],
    ['refusal sin texto', [start, stop('refusal')]],
    ['refusal con texto', [start, text('no puedo'), stop('refusal')]],
    ['refusal en la última línea sin salto', [start, text('x'), noNewline(stop('refusal'))]],
  ])('%s: el lector rechaza', async (_n, parts) => {
    await expect((await run(parts)).text()).rejects.toThrow(FAIL);
  });

  it.each([
    ['a mitad de texto', [text('parcial'), error]],
    ['sin texto previo', [thinking, error]],
  ])('evento error %s: rechaza y cancela el lector', async (_n, parts) => {
    await expect((await run(parts, { open: true })).text()).rejects.toThrow('Overloaded');
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('evento error en la última línea sin salto: rechaza', async () => {
    await expect((await run([text('parcial'), noNewline(error)])).text()).rejects.toThrow('Overloaded');
  });

  it('última línea sin salto: interpreta stop_reason y usage', async () => {
    const out = await (await run([start, text('hola'), noNewline(stop('max_tokens'))])).text();
    expect(out).toContain('WPLANNER_TRUNCATED');
    expect(out).toContain('"tokens_output":5');
  });

  it('última línea sin salto con el único texto: se entrega', async () => {
    // Contrato B, punto 9: sin stop_reason es error; por eso llega antes del texto.
    const out = await (await run([start, stop('end_turn'), noNewline(text('único'))])).text();
    expect(out.startsWith('único')).toBe(true);
  });
});

describe('chat-stream: flujo de la IA y cupo', () => {
  const run = async (parts, opts) => {
    provider(parts, opts);
    const res = await call(chat, { projectId: 1, userMessage: 'hola' });
    expect(res.status).toBe(200);
    return res;
  };

  it('respuesta normal: entrega y guarda el texto, no devuelve cupo', async () => {
    const res = await run([start, thinking, text('Buen '), text('equipo'), stop('end_turn')]);
    expect(await res.text()).toBe('Buen equipo');
    expect(releases()).toBe(0);
    expect(assistantRows()).toMatchObject([{ content: 'Buen equipo', tokens_input: 10, tokens_output: 5 }]);
  });

  it.each([
    // Con max_tokens el cupo ya no vuelve (contrato B, punto 9): se prueba en seg-b.ia.test.js.
    ['solo razonamiento', [start, thinking, stop('end_turn')]],
    ['texto solo de espacios', [start, text('   '), text('\n'), stop('end_turn')]],
    ['flujo vacío', []],
  ])('%s: rechaza, devuelve el cupo una vez y no guarda respuesta', async (_n, parts) => {
    await expect((await run(parts)).text()).rejects.toThrow('La IA no generó respuesta.');
    expect(releases()).toBe(1);
    expect(assistantRows()).toEqual([]);
  });

  it('refusal sin texto: entrega el aviso y no devuelve cupo', async () => {
    const res = await run([start, stop('refusal')]);
    expect(await res.text()).toBe('No puedo responder esa solicitud. Intenta reformularla.');
    expect(releases()).toBe(0);
  });

  it('evento error sin texto: cancela el lector y devuelve el cupo una vez', async () => {
    await expect((await run([thinking, error], { open: true })).text()).rejects.toThrow('Overloaded');
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(releases()).toBe(1);
    expect(assistantRows()).toEqual([]);
  });

  const partialRow = (tokensOutput, cost) => ({
    session_id: 1,
    role: 'assistant',
    content: 'parcial',
    tokens_input: 10,
    tokens_output: tokensOutput,
    cost_usd: expect.closeTo(cost, 12),
  });

  // Sonnet 5.6: $2 entrada / $10 salida por 1M de tokens.
  it.each([
    ['antes de message_delta', [start, text('parcial'), error], 0, 0.00002],
    ['con los tokens de salida ya informados', [start, text('parcial'), stop(null), error], 5, 0.00007],
  ])('evento error tras texto parcial (%s): guarda el parcial con su coste y no devuelve cupo', async (_n, parts, out, cost) => {
    await expect((await run(parts, { open: true })).text()).rejects.toThrow('Overloaded');
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(releases()).toBe(0);
    expect(assistantRows()).toEqual([partialRow(out, cost)]);
  });

  it('corte de red tras texto parcial: guarda el parcial y no devuelve cupo', async () => {
    let pulls = 0;
    const body_ = new ReadableStream({
      pull(c) {
        if (pulls++ === 0) c.enqueue(new TextEncoder().encode(start + text('parcial')));
        else c.error(new Error('corte de red'));
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body_, { status: 200 })));
    const res = await call(chat, { projectId: 1, userMessage: 'hola' });
    await expect(res.text()).rejects.toThrow('corte de red');
    expect(releases()).toBe(0);
    expect(assistantRows()).toEqual([partialRow(0, 0.00002)]);
  });

  it('espacios y después evento error: es sin texto, devuelve el cupo una vez, no guarda ni envía nada', async () => {
    const res = await run([], { open: true });
    const reads = await readEager(res, [start, text('  '), error]);
    expect(reads[0]).toEqual({ error: 'Overloaded' });
    expect(releases()).toBe(1);
    expect(assistantRows()).toEqual([]);
  });

  it.each([
    ['el insert devuelve error', () => Promise.resolve({ data: null, error: { message: 'sin base' } })],
    ['el insert lanza', () => { throw new Error('sin base'); }],
  ])('fallo al guardar el parcial (%s): el lector recibe el error original', async (_n, fail) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.insert = vi.fn((_t, row) => (row.role === 'assistant' ? fail() : undefined));
    await expect((await run([start, text('parcial'), error], { open: true })).text()).rejects.toThrow('Overloaded');
    expect(assistantRows()).toHaveLength(1);
    expect(releases()).toBe(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('[chat-stream]'), expect.anything());
    log.mockRestore();
  });

  it('solo espacios: no se envía nada al lector', async () => {
    const res = await run([], { open: true });
    const reads = await readEager(res, [start, text('   '), text('\n'), stop('end_turn')]);
    expect(reads[0]).toEqual({ error: 'La IA no generó respuesta.' });
  });

  it('text_delta tras el evento error en el mismo fragmento: no se procesa', async () => {
    const res = await run([], { open: true });
    const reads = await readEager(res, [start + text('a') + error + text('b') + stop('end_turn')]);
    expect(reads.slice(0, 2)).toEqual([{ value: 'a' }, { error: 'Overloaded' }]);
    expect(assistantRows()).toMatchObject([{ content: 'a', tokens_output: 0 }]);
  });

  it('última línea sin salto: entrega el texto pendiente', async () => {
    const res = await run([start, stop('end_turn'), noNewline(text('único'))]);
    expect(await res.text()).toBe('único');
    expect(releases()).toBe(0);
  });

  it('message_delta final sin salto: registra los tokens de salida', async () => {
    const res = await run([start, text('ok'), noNewline(stop('end_turn'))]);
    expect(await res.text()).toBe('ok');
    expect(assistantRows()).toMatchObject([{ tokens_output: 5 }]);
  });
});

const ALL = [...REPORTS, ['chat-stream', chat, { projectId: 1, userMessage: 'hola' }]];

describe.each(ALL)('%s: espacios iniciales y cola tras error', (name, handler, body) => {
  const run = async (parts, opts) => {
    provider(parts, opts);
    const res = await call(handler, body);
    expect(res.status).toBe(200);
    return res;
  };
  const bytes = async (parts) => Array.from(new Uint8Array(await (await run(parts)).arrayBuffer()));

  it('los retiene y envía junto al primer texto, idéntico byte a byte', async () => {
    const end = stop('end_turn');
    const split = [start, text('  '), text('\n\t'), text('<p>á'), text(' '), text('</p>\n'), end];
    const reader = (await run(split)).body.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe('  \n\t<p>á');
    await reader.cancel();

    const joined = await bytes(split);
    expect(joined).toEqual(await bytes([start, text('  \n\t<p>á </p>\n'), end]));
    const literal = Array.from(new TextEncoder().encode('  \n\t<p>á </p>\n'));
    expect(joined.slice(0, literal.length)).toEqual(literal);
    if (name === 'chat-stream') {
      expect(joined).toEqual(literal);
      expect(assistantRows()[0].content).toBe('  \n\t<p>á </p>\n');
    }
  });

  it('primer fragmento con espacios y texto juntos: se envía completo', async () => {
    const reader = (await run([start, text('  hola'), stop('end_turn')])).body.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('  hola');
    await reader.cancel();
  });

  it('solo espacios: el lector no recibe nada antes del error', async () => {
    const res = await run([], { open: true });
    const reads = await readEager(res, [start, text('  '), text('\n'), stop('end_turn')]);
    expect(reads[0].error).toMatch(/La IA no/);
  });

  it('no envía el texto que viene tras el error en el mismo fragmento', async () => {
    const res = await run([], { open: true });
    const reads = await readEager(res, [start + text('antes') + error + text('después')]);
    expect(reads.slice(0, 2)).toEqual([{ value: 'antes' }, { error: 'Overloaded' }]);
  });
});
