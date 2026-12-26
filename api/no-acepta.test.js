// Quien no acepta los textos (26-dic): _auth.js y los manejadores son los reales; la sesión es un
// ES256 doble. Base, Hub y Mercado Pago son dobles; otra red hace fallar. Las filas son las que
// deja Postgres con las migraciones (supabase/tests/no_acepta.sql): la baja anotada deja la fila
// 'cancelled' con la misma fecha y hub_sigue_vivo en falso.
import crypto from 'node:crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fakeRes, redFalsa } from '../supabase/tests/dobles.js';

const U = '00000000-0000-0000-0000-0000000000a1';
const CORREO = 'dueno@qa.test';
const llaves = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const parte = `${b64({ alg: 'ES256', kid: 'doble' })}.${b64({ sub: U, email: CORREO, aud: 'authenticated', iss: 'http://db.doble/auth/v1', exp: 4102444800 })}`;
const TOKEN = `${parte}.${crypto.sign('sha256', Buffer.from(parte), { key: llaves.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });

const DIA = 86_400_000;
const AHORA = Date.parse('2026-12-26T15:00:00Z');
const en = (d) => new Date(AHORA + d * DIA).toISOString();
const hubFila = (cambios = {}, meta = {}) => ({
  tier: 'pro_solo', status: 'active', current_period_end: en(20), last_payment_at: en(-10), mp_preapproval_id: null,
  metadata: { provider: 'wompi-hub', last_event: 'suscripcion.cobrada', hub_suscripcion_id: 's1', ...meta }, ...cambios,
});
const F = {
  activa: () => hubFila(),
  cancelada: () => hubFila({ status: 'cancelled' }, { baja: 'cancelacion' }),
  pausada: () => hubFila({ status: 'cancelled' }, { baja: 'pausa' }),
  vencida: () => hubFila({ status: 'cancelled', current_period_end: en(-3) }, { baja: 'cancelacion' }),
  mora: () => hubFila({ current_period_end: en(-3) }),
  reembolsada: () => hubFila({ status: 'cancelled', tier: 'free' }, { baja: 'reembolso' }),
  cortesia: () => hubFila({ status: 'active' }, { grant: 'comp' }),
};

let s;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(AHORA);
  vi.resetModules();
  for (const [k, v] of Object.entries({
    SUPABASE_URL: 'http://db.doble', SUPABASE_ANON_KEY: 'doble', SUPABASE_SERVICE_ROLE_KEY: 'doble', MP_ACCESS_TOKEN: 'doble',
    HUB_WEBHOOK_SECRET: 'secreto-ficticio', HUB_APP_SLUG: 'w-planner', HUB_WEBHOOK_URL: 'http://hub.doble/api/x', VITE_WOMPI_CHECKOUT_ENABLED: 'false',
  })) vi.stubEnv(k, v);
  s = {
    aceptada: false, fila: F.activa(), hub: 'cobra', filaCaida: false, anotaFalla: false, intentos: 0, tope: false,
    respuestas: [], ids: ['s1'], cancelaciones: [], hechos: [], consultasHub: 0,
  };
  redFalsa(vi, [
    ['/auth/v1/.well-known', () => json({ keys: [{ ...llaves.publicKey.export({ format: 'jwk' }), kid: 'doble', alg: 'ES256', use: 'sig' }] })],
    ['/rpc/mi_aceptacion_legal', () => json({ aceptada: s.aceptada, version: 'v', ruta: '' })],
    ['/rpc/check_rate_limit', () => json(!(s.tope && ++s.intentos > 5))],
    ['/rpc/hub_sigue_vivo', (_u, o) => json(s.hub === 'cobra' || (JSON.parse(o.body).p_en_pausa && s.hub === 'pausa'))],
    ['/rest/v1/users_premium', () => (s.filaCaida ? json({ message: 'caída' }, 500) : json(s.fila ? [s.fila] : []))],
    ['/rest/v1/hub_suscripcion_hechos', (_u, o) => {
      if (s.anotaFalla) return json({ message: 'permiso' }, 403);
      s.hechos.push(...[JSON.parse(o.body)].flat());
      s.hub = null;
      s.fila = { ...s.fila, status: 'cancelled', metadata: { ...s.fila.metadata, baja: 'cancelacion' } };
      return json([], 201);
    }],
    ['/api/wompi/suscripciones/cancelar-por-email', (_u, o) => {
      s.consultasHub++;
      const h = o.headers;
      expect(h['X-Signature']).toBe(crypto.createHmac('sha256', 'secreto-ficticio').update(`w-planner.${h['X-Timestamp']}.${o.body}`).digest('hex'));
      s.cancelaciones.push(JSON.parse(o.body).cliente_email);
      const r = s.respuestas.shift() ?? 200;
      if (r === 'red') throw new TypeError('fetch failed');
      return json({ ok: r === 200, canceladas_ids: s.ids }, r);
    }],
  ]);
  for (const m of ['log', 'warn', 'error']) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const auth = async (opciones) => {
  const { getAuthenticatedUser } = await import('./_auth.js');
  return getAuthenticatedUser(TOKEN, opciones).then(() => 200, (e) => e.status);
};
async function portal(method = 'GET', { body, query = {} } = {}) {
  const { default: handler } = await import('./subscription-portal.js');
  const res = fakeRes();
  await handler({ method, headers: { authorization: `Bearer ${TOKEN}` }, body, query }, res);
  return res;
}
const noAcepto = () => portal('POST', { body: { no_acepto: true } });

describe('quién usa la API y la IA sin haber aceptado', () => {
  it.each([
    ['activa', 'cobra', 403], ['cancelada', null, 200], ['pausada', 'pausa', 200], ['vencida', null, 403],
    ['mora', 'cobra', 403], ['reembolsada', null, 403], ['cortesia', null, 403],
  ])('%s', async (caso, hub, status) => {
    Object.assign(s, { fila: F[caso](), hub });
    expect(await auth()).toBe(status);
    expect(await auth({ paraComprar: true })).toBe(403);
  });

  it('sin fila (plan gratis): 403; aceptó: 200', async () => {
    s.fila = null;
    expect(await auth()).toBe(403);
    s.aceptada = true;
    expect(await auth({ paraComprar: true })).toBe(200);
  });

  it('plan ilegible: 503, no entra', async () => {
    s.filaCaida = true;
    expect(await auth()).toBe(503);
  });

  it('ninguna petición normal consulta al Hub', async () => {
    Object.assign(s, { fila: F.cancelada(), hub: null });
    await auth();
    expect(s.consultasHub).toBe(0);
  });

  it('fin de día en Colombia: entra hasta el último segundo pagado', async () => {
    Object.assign(s, { fila: hubFila({ status: 'cancelled', current_period_end: '2027-01-01T04:59:59Z' }, { baja: 'cancelacion' }), hub: null });
    vi.setSystemTime(Date.parse('2027-01-01T04:00:00Z'));
    expect(await auth()).toBe(200);
    vi.setSystemTime(Date.parse('2027-01-01T05:00:00Z'));
    expect(await auth()).toBe(403);
  });

  it('comprar por Mercado Pago sin aceptar: 403, también con días pagados', async () => {
    Object.assign(s, { fila: F.cancelada(), hub: null });
    const { default: handler } = await import('./mp-subscribe.js');
    const res = fakeRes();
    await handler({ method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: { tier: 'pro_solo' } }, res);
    expect(res.statusCode).toBe(403);
  });
});

describe('«No acepto»', () => {
  it('cancela, anota la baja con el id del aviso, conserva la fecha y no repite', async () => {
    const fin = s.fila.current_period_end;
    const r = await noAcepto();
    expect(r.statusCode).toBe(200);
    expect(r.body).toMatchObject({ cancelado: true });
    expect(s.hechos).toEqual([expect.objectContaining({ user_id: U, evento_id: 'subcancel:s1', tipo: 'cancelacion' })]);
    expect((await noAcepto()).statusCode).toBe(200);
    expect(s.cancelaciones).toEqual([CORREO]);
    expect(s.fila.current_period_end).toBe(fin);
    expect(await auth()).toBe(200);
  });

  it('pausada: también se cancela', async () => {
    Object.assign(s, { fila: F.pausada(), hub: 'pausa' });
    expect((await noAcepto()).statusCode).toBe(200);
    expect(s.cancelaciones).toHaveLength(1);
  });

  it.each([
    ['0 canceladas / ya_cancelada', () => (s.ids = [])],
    ['500 dos veces', () => (s.respuestas = [500, 500])],
    ['401', () => (s.respuestas = [401])],
    ['sin red', () => (s.respuestas = ['red'])],
    ['no se puede anotar la baja', () => (s.anotaFalla = true)],
  ])('%s: no lo afirma', async (_c, preparar) => {
    preparar();
    const r = await noAcepto();
    expect(r.statusCode).toBe(502);
    expect(r.body.error).toContain('NO está cancelado');
  });

  it('500 y luego bien: confirma', async () => {
    s.respuestas = [500, 200];
    expect((await noAcepto()).statusCode).toBe(200);
  });

  it('pestaña vieja: si ya aceptó, 409 y no cancela', async () => {
    s.aceptada = true;
    expect((await noAcepto()).statusCode).toBe(409);
    expect(s.cancelaciones).toEqual([]);
  });

  it('plan ilegible: 503 y no cancela', async () => {
    s.filaCaida = true;
    const r = await noAcepto();
    expect(r.statusCode).toBe(503);
    expect(r.body.error).toContain('NO se canceló');
    expect(s.cancelaciones).toEqual([]);
  });

  it('tope: el sexto intento no llama al Hub', async () => {
    Object.assign(s, { tope: true, ids: [] });
    for (let i = 0; i < 5; i++) await noAcepto();
    const antes = s.consultasHub;
    expect((await noAcepto()).statusCode).toBe(429);
    expect(s.consultasHub).toBe(antes);
  });

  it('Mercado Pago anotado como vivo que no se puede cancelar: no lo afirma', async () => {
    Object.assign(s, { hub: null, fila: { ...F.cancelada(), metadata: { provider: 'wompi-hub', baja: 'cancelacion', mp_retiradas: { pre9: 'viva' } } } });
    const r = await noAcepto();
    expect(r.statusCode).toBeGreaterThanOrEqual(400);
    expect(r.body.cancelado).toBeUndefined();
  });
});

describe('portal y plan', () => {
  it('GET ?plan=1 dice lo pagado sin exigir aceptación', async () => {
    expect((await portal('GET', { query: { plan: '1' } })).body).toMatchObject({ renueva: true, cancelable: true });
  });

  it('plan vigente del Hub sin aceptar: 403, sin enlace', async () => {
    const r = await portal();
    expect(r.statusCode).toBe(403);
    expect(r.body.url).toBeUndefined();
  });

  it.each([['pausada', 'pausa'], ['mora', 'cobra']])('%s: portal abierto para cancelar, comprar no (W-1)', async (caso, hub) => {
    Object.assign(s, { fila: F[caso](), hub });
    const r = await portal();
    expect(r.statusCode).toBe(200);
    expect(r.body.url).toContain('/mi-suscripcion');
    expect(r.body.falta_aceptar).toBe(true);
    s.aceptada = true;
    expect((await portal()).body.falta_aceptar).toBeUndefined();
  });

  it.each([['cancelada', null], ['activa', 'cobra']])('%s: avisa falta_aceptar o cierra, para no abrir el pago', async (caso, hub) => {
    Object.assign(s, { fila: F[caso](), hub });
    expect((await portal()).body.falta_aceptar).toBe(true);
  });
});
