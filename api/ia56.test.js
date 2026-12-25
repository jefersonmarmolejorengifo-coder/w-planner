// ia56: datos bien rotulados en los informes, caché del chat estable y costo anotado (contrato W1-W5). Sin red.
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

const { default: monthly } = await import('./generate-monthly-report.js');
const { default: evolution, buildProfiles } = await import('./generate-evolution.js');
const { default: chat } = await import('./chat-stream.js');

const sse = (e) => `data: ${JSON.stringify(e)}\n`;
const start = sse({ type: 'message_start', message: { usage: { input_tokens: 1000, cache_creation_input_tokens: 2000, cache_read_input_tokens: 100_000 } } });
const texto = (t) => sse({ type: 'content_block_delta', delta: { type: 'text_delta', text: t } });
const stop = (r) => sse({ type: 'message_delta', delta: { stop_reason: r }, usage: { output_tokens: 500 } });

function base(tablas = {}, dias = {}) {
  h.db = fakeDb((op) => {
    if (op.rpc === 'project_chat_consume_quota') return { data: { allowed: true } };
    if (op.rpc === 'reservar_evolucion') return { data: { can_generate: true, reserva: 'res-1' } };
    if (op.rpc === 'participant_days_active') return { data: dias[op.args.p_name] ?? 0 };
    if (op.rpc === 'team_pulse_for_project') return { data: [] };
    if (op.rpc) return { data: true };
    if (op.op === 'select' && tablas[op.table] !== undefined) return { data: tablas[op.table] };
    if (op.table === 'projects') return { data: { id: 1, name: 'P', owner_id: 'u1' } };
    if (op.table === 'chat_sessions') return { data: { id: 1, project_id: 1 } };
    if (op.table === 'user_evolutions') return { data: op.filtros.some(([f, n]) => f === 'limit' && n === 1) ? null : [] };
    return { data: [] };
  });
}
const escrito = (tabla, tipo) => h.db.ops.filter((o) => o.table === tabla && o.op === tipo).map((o) => o.payload);

const EVOLUTIVO = { projectId: 1, periodStart: '2026-10-01', periodEnd: '2026-12-01' };
const MENSUAL = { projectId: 1, monthStart: '2026-11-01', monthEnd: '2026-11-30' };
const CHAT = { projectId: 1, userMessage: 'hola' };
const pedir = (handler, body) => handler(new Request('http://localhost/api', {
  method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' }, body: JSON.stringify(body),
}));
// Cuerpo que recibiría el modelo.
async function enviado(handler, body) {
  let cuerpo;
  redFalsa(vi, [['anthropic', (_u, o) => {
    cuerpo = JSON.parse(o.body);
    return new Response(start + texto('<p>ok</p>') + stop('end_turn'), { status: 200 });
  }]]);
  await (await pedir(handler, body)).text();
  return cuerpo;
}

beforeEach(() => {
  vi.stubEnv('ANTHROPIC_API_KEY', 'doble');
  vi.stubEnv('SUPABASE_URL', 'http://db.doble');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '');
  for (const m of ['log', 'warn', 'error']) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const tarea = (id, responsible, extra = {}) => ({ id, responsible, status: 'En curso', updated_at: '2026-11-10T10:00:00Z', ...extra });

describe('evolutivo: quién tiene suficiente data (W1)', () => {
  const listas = async (dias) => {
    base({ tasks: Object.keys(dias).map((n, i) => tarea(i + 1, n)) }, dias);
    const prompt = (await enviado(evolution, EVOLUTIVO)).messages[0].content;
    const [, conData, resto] = prompt.split(/PARTICIPANTES CON SUFICIENTE DATA[^\n]*:|EN CONSTRUCCIÓN:/);
    return { conData, enConstruccion: resto.split('CONTEXTO HISTÓRICO')[0] };
  };

  it('el corte es de 60 días y nadie sale en las dos listas', async () => {
    const { conData, enConstruccion } = await listas({ Veterana: 200, Justa: 60, Casi: 59, Nueva: 0 });
    expect([...conData.matchAll(/=== (.+?) ===/g)].map((m) => m[1]).sort()).toEqual(['Justa', 'Veterana']);
    expect([...enConstruccion.matchAll(/^- (.+?): \d+\/60 días$/gm)].map((m) => m[1]).sort()).toEqual(['Casi', 'Nueva']);
  });

  it('si nadie llega al mínimo, la primera lista lo dice', async () => {
    const { conData, enConstruccion } = await listas({ Casi: 59 });
    expect(conData.trim()).toBe('(ninguna persona con suficientes días aún)');
    expect(enConstruccion).toContain('Casi: 59/60 días');
  });

  it('si todos llegan, no hay nadie en construcción', async () => {
    const { conData, enConstruccion } = await listas({ Justa: 60 });
    expect(conData).toContain('=== Justa ===');
    expect(enConstruccion.trim()).toBe('(ninguna)');
  });
});

describe('evolutivo: fecha de los comentarios (W2)', () => {
  const comentario = (task_id, created_at, text) => ({ task_id, author_name: 'Ana', created_at, text });

  it('cada comentario de la muestra lleva la suya', async () => {
    base({ tasks: [tarea(1, 'Ana')], task_comments: [
      comentario(7, '2026-10-05T23:59:59+00:00', 'arranco'), comentario(8, '2026-11-20T08:00:00.123Z', 'sigo'),
    ] }, { Ana: 90 });
    const prompt = (await enviado(evolution, EVOLUTIVO)).messages[0].content;
    const muestra = prompt.split('Muestra de comentarios:')[1].split('- Señales')[0].trim().split('\n').map((l) => l.trim());
    expect(muestra).toHaveLength(2);
    expect(muestra[0]).toMatch(/2026-10-05.*arranco/);
    expect(muestra[1]).toMatch(/2026-11-20.*sigo/);
  });

  it.each([[199, false], [200, true]])('la fecha no cuenta como palabra: con %i de texto, verbosidad_sin_cierre = %s', (n, esperado) => {
    const [ana] = buildProfiles({
      tasks: [tarea(1, 'Ana')], daysActiveMap: { Ana: 90 },
      periodStart: EVOLUTIVO.periodStart, periodEnd: EVOLUTIVO.periodEnd,
      // Cinco comentarios de una letra por palabra: 200 caracteres dan 100 palabras como mucho.
      commentsByAuthor: { Ana: Array.from({ length: 5 }, (_, i) => comentario(i, '2026-11-01T00:00:00Z', Array(i < 4 ? 40 : n - 164).fill('a').join(' '))) },
    });
    expect(ana.commentsSample.join(' ').split(/\s+/)).toHaveLength(n + 1);
    expect(ana.signals.includes('verbosidad_sin_cierre')).toBe(esperado);
  });
});

describe('chat: bloque con caché (W3)', () => {
  const system = async (historial) => {
    base({ chat_messages: historial, tasks: [tarea(1, 'Ana', { title: 'T' })] });
    return (await enviado(chat, CHAT)).system;
  };

  it('lo cacheado es idéntico entre el primer turno y el segundo; la frase va después y sin caché', async () => {
    const primero = await system([]);
    const segundo = await system([{ role: 'assistant', content: 'bien' }, { role: 'user', content: 'antes' }]);
    const ultimo = (s) => s.findLastIndex((b) => b.cache_control);
    const prefijo = (s) => s.slice(0, ultimo(s) + 1);
    expect(prefijo(segundo)).toEqual(prefijo(primero));
    expect(prefijo(primero).at(-1).text).toMatch(/^<contexto>\n[\s\S]*#1 [\s\S]*\n<\/contexto>$/);
    const cola = (s) => s.slice(ultimo(s) + 1).map((b) => b.text).join('');
    expect(cola(primero)).toContain('primer mensaje del PO');
    expect(cola(segundo)).toContain('Continúa la conversación');
    expect(cola(segundo)).not.toContain('primer mensaje del PO');
  });
});

describe('mensual: comparación con informes anteriores (W4)', () => {
  it('no pide un promedio histórico que no se entrega; compara solo si hay informes', async () => {
    base();
    const sin = await enviado(monthly, MENSUAL);
    const instrucciones = sin.system.map((b) => b.text).join('\n');
    expect(instrucciones).not.toMatch(/promedio histórico/i);
    expect(instrucciones).toMatch(/Lo que pasó este mes.*informes anteriores si los hay/);
    expect(sin.messages[0].content).toContain('No hay reportes mensuales anteriores');

    base({ report_history: [{ period_start: '2026-10-01', period_end: '2026-10-31', plain_text: 'OCTUBRE' }] });
    const con = await enviado(monthly, MENSUAL);
    expect(con.messages[0].content).toContain('OCTUBRE');
    expect(con.messages[0].content).not.toContain('No hay reportes mensuales anteriores');
  });
});

// 1000 de entrada, 2000 escritos en caché, 100.000 leídos y 500 de salida.
const SONNET = 0.022;
const OPUS = 0.044;
describe.each([['mensual', monthly, MENSUAL, SONNET, 0.017], ['evolutivo', evolution, EVOLUTIVO, OPUS, 0.034], ['chat', chat, CHAT, SONNET, 0.017]])(
  '%s: lo cobrado queda anotado con su costo (W5 y casos borde)', (nombre, handler, body, total, sinSalida) => {
    // Costo anotado, esté donde esté: uso_ia o, si el chat entregó algo, su mensaje.
    const costos = () => [...escrito('uso_ia', 'insert'), ...escrito('uso_ia', 'update'), ...escrito('chat_messages', 'insert')]
      .filter((f) => f.role !== 'user').map((f) => f.cost_usd);
    const correr = async (partes) => {
      base();
      redFalsa(vi, [['anthropic', () => new Response(partes.join(''), { status: 200 })]]);
      await (await pedir(handler, body)).text().catch(() => {});
    };

    it.each([
      ['completa', [start, texto('<p>x</p>'), stop('end_turn')]],
      ['cortada por max_tokens', [start, texto('<p>x'), stop('max_tokens')]],
      ['max_tokens sin texto', [start, stop('max_tokens')]],
      ['vacía', [start, stop('end_turn')]],
      ['negada', [start, stop('refusal')]],
      ['negada a mitad', [start, texto('<p>x'), stop('refusal')]],
    ])('%s', async (_n, partes) => {
      await correr(partes);
      expect(costos()).toHaveLength(1);
      expect(costos()[0]).toBeCloseTo(total, 9);
    });

    it('sin stop_reason: cuenta lo que se conoce', async () => {
      await correr([start, texto('<p>x')]);
      expect(costos()).toHaveLength(1);
      expect(costos()[0]).toBeCloseTo(sinSalida, 9);
    });

    it('cancelada por el navegador: cuenta lo que se conoce', async () => {
      base();
      redFalsa(vi, [['anthropic', () => new Response(new ReadableStream({
        start(c) { c.enqueue(new TextEncoder().encode(start + texto('hola'))); },
      }), { status: 200 })]]);
      const lector = (await pedir(handler, body)).body.getReader();
      await lector.read();
      await lector.cancel();
      expect(costos()).toHaveLength(1);
      expect(costos()[0]).toBeCloseTo(sinSalida, 9);
      expect(escrito('uso_ia', 'insert')).toMatchObject([{ estado: 'fallido' }]);
    });
  });
