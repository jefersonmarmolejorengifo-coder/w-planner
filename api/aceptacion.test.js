// WP-04: el servidor exige la aceptación vigente (contrato, puntos 1 y 3). _auth.js y los manejadores
// son los reales; la sesión es un ES256 doble. Todo lo exterior es un doble y otra red hace fallar.
import crypto from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fakeRes, redFalsa } from '../supabase/tests/dobles.js';

vi.stubEnv('VITE_WOMPI_CHECKOUT_ENABLED', 'false');

const U = '00000000-0000-0000-0000-0000000000a1';
const CORREO = 'dueno@qa.test';
const llaves = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const parte = `${b64({ alg: 'ES256', kid: 'doble' })}.${b64({ sub: U, email: CORREO, aud: 'authenticated', iss: 'http://db.doble/auth/v1', exp: 4102444800 })}`;
const TOKEN = `${parte}.${crypto.sign('sha256', Buffer.from(parte), { key: llaves.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
let aceptacion;
let red;
let registro;
beforeEach(() => {
  for (const [k, v] of Object.entries({
    SUPABASE_URL: 'http://db.doble', SUPABASE_ANON_KEY: 'doble', SUPABASE_SERVICE_ROLE_KEY: 'doble', ANTHROPIC_API_KEY: 'doble',
    RESEND_API_KEY: 'doble', REPORT_FROM_EMAIL: 'no-responder@qa.test', MP_ACCESS_TOKEN: 'doble', CRON_SECRET: 'secreto-cron-doble',
    VITE_WOMPI_CHECKOUT_ENABLED: 'false', APP_BASE_URL: 'http://app.doble',
  })) vi.stubEnv(k, v);
  aceptacion = () => json({ aceptada: false, version: 'v', ruta: '' });
  red = redFalsa(vi, [
    ['/auth/v1/.well-known', () => json({ keys: [{ ...llaves.publicKey.export({ format: 'jwk' }), kid: 'doble', alg: 'ES256', use: 'sig' }] })],
    ['/rpc/mi_aceptacion_legal', () => aceptacion()],
    ['/rest/v1/sprints', () => json({ id: 7, project_id: 1 })], // open-retro lee el sprint antes de la sesión
    ['/rest/v1/rpc/', () => json(true)],
    ['/rest/v1/', () => json([])],
  ]);
  registro = [];
  vi.spyOn(console, 'error').mockImplementation((...a) => registro.push(a.join(' ')));
  for (const m of ['log', 'warn']) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const fechas = { projectId: 1, weekStart: '2026-12-01', weekEnd: '2026-12-07' };
const RUTAS = {
  'capture-referral': { body: { referral_code: 'ABCD2345' } },
  'chat-stream': { web: true, body: { projectId: 1, userMessage: 'hola' } },
  'generate-evolution': { web: true, body: { projectId: 1, periodStart: '2026-12-01', periodEnd: '2026-12-07' } },
  'generate-monthly-report': { web: true, body: { projectId: 1, monthStart: '2026-12-01', monthEnd: '2026-12-31' } },
  'generate-report': { web: true, body: fechas },
  'generate-scrum-report': { web: true, fetch: true, body: fechas },
  invite: { body: { email: 'otro@qa.test', projectId: 1 } },
  'mp-subscribe': { body: { tier: 'pro_solo' } },
  'open-retro': { body: { sprintId: 7 } },
  'save-evolution': { body: { projectId: 1, periodStart: '2026-12-01', periodEnd: '2026-12-07', html: '<p>x</p>' } },
  'send-report': { body: { ...fechas, emails: ['otro@qa.test'], html: '<p>x</p>' } },
  'submit-retro': { body: { periodId: 1, emoji: '😄', liked: 'a', disliked: 'b' } },
};

async function llamar(nombre, { method = 'POST' } = {}) {
  const ruta = RUTAS[nombre] ?? { body: {} };
  const mod = await import(`./${nombre}.js`);
  const cabeceras = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
  if (ruta.web) {
    const handler = ruta.fetch ? mod.default.fetch : mod.default;
    const r = await handler(new Request(`http://app.doble/api/${nombre}`, { method: 'POST', headers: cabeceras, body: JSON.stringify(ruta.body) }));
    return { statusCode: r.status, body: await r.json() };
  }
  const res = fakeRes();
  await mod.default({ method, headers: cabeceras, body: ruta.body, query: {} }, res);
  return res;
}

// Lo único que puede salir sin aceptar: las llaves, la consulta de aceptación y lecturas GET.
const indebidas = () => red.mock.calls
  .map(([url, o]) => `${(o?.method ?? 'GET').toUpperCase()} ${url}`)
  .filter((l) => !l.startsWith('GET http://db.doble/') && !l.endsWith('/rpc/mi_aceptacion_legal'));
const consultas = () => red.mock.calls.filter(([url]) => String(url).endsWith('/rpc/mi_aceptacion_legal'));

it('la lista cubre todas las rutas que piden sesión', () => {
  const api = new URL('./', import.meta.url);
  const conSesion = readdirSync(api)
    .filter((f) => f.endsWith('.js') && !f.includes('.test.') && !f.startsWith('_'))
    .filter((f) => readFileSync(new URL(f, api), 'utf8').includes('getAuthenticatedUser('))
    .map((f) => f.slice(0, -3)).sort();
  expect(conSesion).toEqual([...Object.keys(RUTAS), 'subscription-portal'].sort());
  // La excepción es una sola: ver y cancelar el plan.
  expect(conSesion.filter((f) => readFileSync(new URL(`${f}.js`, api), 'utf8').includes('sinAceptacion'))).toEqual(['subscription-portal']);
});

describe.each(Object.keys(RUTAS))('%s', (nombre) => {
  it('sin aceptar: 403, sin escribir ni llamar a IA, correo o pagos', async () => {
    const res = await llamar(nombre);
    expect(res.statusCode).toBe(403);
    expect(res.body.error).toMatch(/acepta los términos/);
    expect(indebidas()).toEqual([]);
    // La consulta va con la sesión del usuario, nunca con la llave de servicio.
    expect(new Headers(consultas()[0][1].headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
  });

  it.each([
    ['error de la base', () => json({ code: 'XX000', message: 'boom' }, 500)],
    ['42883 (falta una función interna)', () => json({ code: '42883', message: 'no existe' }, 404)],
    ['respuesta vacía', () => json(null)],
    ['red caída', () => { throw new TypeError('fetch failed'); }],
  ])('lectura con %s: 503, no abre en silencio', async (_n, fallo) => {
    aceptacion = fallo;
    const res = await llamar(nombre);
    expect(res.statusCode).toBe(503);
    expect(indebidas()).toEqual([]);
    expect(registro.join()).toMatch(/aceptacion/);
  });
});

describe('código nuevo sin la migración: no bloquea y queda dicho', () => {
  it.each(['PGRST202'])('%s', async (code) => {
    aceptacion = () => json({ code, message: 'no existe' }, 404);
    const res = await llamar('submit-retro');
    expect([401, 403, 503]).not.toContain(res.statusCode);
    expect(registro.join()).toMatch(/falta la migración 20261226120000/);
  });
});

it.each([['{"aceptada":"true"}', { aceptada: 'true' }], ['{}', {}]])('%s no vale como aceptación', async (_n, data) => {
  aceptacion = () => json(data);
  expect((await llamar('submit-retro')).statusCode).toBe(403);
});

it.each(['GET', 'POST'])('subscription-portal %s funciona sin aceptar (ver y cancelar)', async (method) => {
  vi.stubEnv('HUB_PORTAL_URL', 'http://hub.doble');
  const res = await llamar('subscription-portal', { method });
  expect([401, 403]).not.toContain(res.statusCode);
  expect(consultas()).toEqual([]);
});
