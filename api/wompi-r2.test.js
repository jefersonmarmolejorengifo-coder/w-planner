// Wompi por defecto, ronda 2 (QA del contrato wompi-defecto-r2.md, punto 6): con Wompi activo la API no abre
// pagos de Mercado Pago, pero lo que ya existe allí se consulta y se cancela igual. Sin red.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fakeDb, fakeRes, req, redFalsa, tablaPremium } from '../supabase/tests/dobles.js';

const h = vi.hoisted(() => ({ admin: null, sesiones: 0 }));
vi.mock('./_supabase.js', async (orig) => ({ ...(await orig()), createAdminClient: () => h.admin }));
vi.mock('./_auth.js', async (orig) => ({
  ...(await orig()),
  createAdminClient: () => h.admin,
  getAuthenticatedUser: async () => { h.sesiones++; return { id: 'u1', email: 'owner@qa.test' }; },
}));
const { default: mpSubscribe } = await import('./mp-subscribe.js');
const { default: portal } = await import('./subscription-portal.js');

const WOMPI = [['ausente', undefined], ['vacía', ''], ['true', 'true'], ['FALSE', 'FALSE']];
const VALORES = [...WOMPI, ['false', 'false']];
const enDias = (n) => new Date(Date.now() + n * 86_400_000).toISOString();
const planMp = () => ({ user_id: 'u1', tier: 'pro_solo', status: 'active', mp_preapproval_id: 'pre1',
  last_payment_at: enDias(-10), current_period_end: enDias(20), metadata: { provider: 'mercadopago', payment_id: 1 } });
let premium;
const base = (fila = null) => {
  premium = tablaPremium(fila);
  h.admin = fakeDb((op) => (op.rpc === 'check_rate_limit' ? { data: true } : op.rpc === 'hub_sigue_vivo' ? { data: false } : premium.responder(op)));
};
const llamar = async (manejador, valor, peticion) => {
  vi.stubEnv('VITE_WOMPI_CHECKOUT_ENABLED', valor);
  const res = fakeRes();
  await manejador(peticion, res);
  return res;
};
const conSesion = (cuerpo, metodo) => req(cuerpo, { authorization: 'Bearer t' }, metodo);

beforeEach(() => {
  h.sesiones = 0;
  for (const [k, v] of Object.entries({ MP_ACCESS_TOKEN: 'doble', HUB_WEBHOOK_SECRET: 'secreto-hub-doble', HUB_APP_SLUG: 'w-planner',
    HUB_WEBHOOK_URL: 'https://hub.doble/api/webhook-app' })) vi.stubEnv(k, v);
  for (const m of ['log', 'warn', 'error']) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('mp-subscribe', () => {
  it.each(WOMPI.flatMap(([n, v]) => [[n, 'pro_solo', v], [n, 'inventado', v]]))(
    'variable %s, plan %s: 409 y no toca sesión, base ni MP', async (_n, tier, valor) => {
      base();
      const red = redFalsa(vi, []);
      const res = await llamar(mpSubscribe, valor, conSesion({ tier }));
      expect([res.statusCode, res.body]).toEqual([409, { error: 'Recarga la página para pagar' }]);
      expect([red.mock.calls, h.admin.ops, premium.escrituras, h.sesiones]).toEqual([[], [], [], 0]);
    });

  it('false: crea la suscripción en MP y la anota', async () => {
    base();
    const red = redFalsa(vi, [['api.mercadopago.com/preapproval', () => ({ id: 'nuevo', init_point: 'https://mp.test/x' })]]);
    const res = await llamar(mpSubscribe, 'false', conSesion({ tier: 'pro_solo' }));
    expect([res.statusCode, res.body.init_point]).toEqual([200, 'https://mp.test/x']);
    expect(red).toHaveBeenCalledTimes(1);
    expect(premium.escrituras).toHaveLength(1);
  });

  it.each([['OPTIONS', 200], ['GET', 405]])('%s no cambia con Wompi activo: %i', async (metodo, codigo) => {
    base();
    expect((await llamar(mpSubscribe, undefined, conSesion({}, metodo))).statusCode).toBe(codigo);
  });
});

describe.each(VALORES)('lo que ya existe en Mercado Pago, variable %s', (_n, valor) => {
  it('se consulta', async () => {
    base(planMp());
    redFalsa(vi, []);
    const res = await llamar(portal, valor, conSesion({}, 'GET'));
    expect([res.statusCode, res.body.mp_viva, res.body.hub_viva]).toEqual([200, true, false]);
  });

  it('se cancela y conserva los días pagados', async () => {
    const plan = planMp();
    base(plan);
    const pa = (status) => ({ id: 'pre1', status, external_reference: 'u1:pro_solo' });
    const red = redFalsa(vi, [['/preapproval/pre1', (_u, o) => pa(o.method === 'PUT' ? 'cancelled' : 'authorized')]]);
    const res = await llamar(portal, valor, conSesion({}));
    expect([res.statusCode, res.body]).toEqual([200, { ok: true, cancelado: true }]);
    expect(red.mock.calls.filter(([, o]) => o.method === 'PUT')).toHaveLength(1);
    expect(premium.fila).toMatchObject({ status: 'cancelled', current_period_end: plan.current_period_end });
  });
});
