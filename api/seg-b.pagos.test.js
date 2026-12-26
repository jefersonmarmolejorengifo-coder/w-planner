// Seguridad B: Mercado Pago, portal y avisos del Hub (contrato, puntos 4, 5 y 8). Sin red.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fakeDb, fakeRes, req, reqHub, reqMp, redFalsa, tablaPremium } from '../supabase/tests/dobles.js';

const h = vi.hoisted(() => ({ admin: null }));
vi.mock('./_supabase.js', async (orig) => ({ ...(await orig()), createAdminClient: () => h.admin }));
vi.mock('./_auth.js', async (orig) => ({
  ...(await orig()),
  createAdminClient: () => h.admin,
  getAuthenticatedUser: async () => ({ id: 'u1', email: 'owner@qa.test' }),
}));

const { default: mpWebhook, aplicarPreapproval } = await import('./mp-webhook.js');
const { default: mpSubscribe } = await import('./mp-subscribe.js');
const { default: portal } = await import('./subscription-portal.js');
const { default: hub } = await import('./webhooks/hub.js');
const { finPeriodoPagado, planVivo, secretoValido } = await import('./_auth.js');

const AHORA = new Date('2026-12-23T15:00:00Z');
const PAGADO = '2026-12-10T15:00:00.000Z';           // último pago aprobado
const FIN = '2027-01-11T04:59:59.000Z';              // último segundo pagado (10-ene en Colombia)
const VENCIDO = { last_payment_at: '2026-10-01T15:00:00.000Z', current_period_end: '2026-11-02T04:59:59.000Z' };
const fila = (extra = {}) => ({
  user_id: 'u1', tier: 'pro_solo', status: 'active', mp_preapproval_id: 'pre1',
  last_payment_at: PAGADO, current_period_end: FIN, metadata: { provider: 'mercadopago', payment_id: 1 }, ...extra,
});
const pa = (status, extra = {}) => ({ id: 'pre1', status, external_reference: 'u1:pro_solo', next_payment_date: '2027-05-01T00:00:00Z', ...extra });

let premium;
function base(inicial) {
  premium = tablaPremium(inicial);
  h.admin = fakeDb((op) => (op.rpc === 'check_rate_limit' ? { data: true } : premium.responder(op)));
  return premium;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(AHORA);
  vi.stubEnv('MP_ACCESS_TOKEN', 'doble');
  vi.stubEnv('VITE_WOMPI_CHECKOUT_ENABLED', 'false'); // mp-subscribe solo opera como respaldo
  vi.stubEnv('MP_WEBHOOK_SECRET', 'secreto-doble');
  vi.stubEnv('HUB_WEBHOOK_SECRET', 'secreto-hub-doble');
  vi.stubEnv('HUB_WEBHOOK_URL', '');
  redFalsa(vi, []);
  for (const m of ['log', 'warn', 'error']) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

let n = 0;
async function pago(payment) {
  redFalsa(vi, [['/authorized_payments/', () => new Response('{}', { status: 404 })],
    ['/v1/payments/', () => ({ external_reference: 'u1:pro_solo', preapproval_id: 'pre1', ...payment })],
    ['api.mercadopago.com/preapproval/', () => pa('authorized')]]);
  const res = fakeRes();
  await mpWebhook(reqMp('payment', String(payment.id), 'secreto-doble', `r${n++}`), res);
  return res;
}
const rechazado = { id: 9, status: 'rejected', date_created: '2026-12-22T15:00:00Z', date_approved: null };
const aprobado = (id, fecha) => ({ id, status: 'approved', date_approved: fecha, date_created: fecha, transaction_amount: 0 });

describe('Mercado Pago: pagos (V5, D1, D2)', () => {
  it.each([['sin plan vigente', fila(VENCIDO)], ['activo', fila()], ['cancelado', fila({ status: 'cancelled' })]])(
    'un rechazo sobre un plan %s no toca la fecha del último pago ni el fin de periodo', async (_n, f) => {
      base(f);
      expect((await pago(rechazado)).statusCode).toBe(200);
      expect(premium.fila.last_payment_at).toBe(f.last_payment_at);
      expect(premium.fila.current_period_end).toBe(f.current_period_end);
    });

  it('rechazo de otra suscripción sobre un plan del Hub: no cambia nada', async () => {
    base(fila({ metadata: { provider: 'wompi-hub', hub_evento_id: 'e1' } }));
    await pago({ ...rechazado, preapproval_id: 'otra' });
    expect(premium.escrituras).toEqual([]);
  });

  it('pago aprobado guarda su fin de periodo (04:59:59 UTC del día siguiente)', async () => {
    base(fila(VENCIDO));
    await pago(aprobado(2, '2026-12-23T14:00:00Z'));
    expect(premium.fila).toMatchObject({ status: 'active', last_payment_at: '2026-12-23T14:00:00.000Z', current_period_end: '2027-01-24T04:59:59.000Z' });
  });

  it('pago repetido no reactiva una baja', async () => {
    base(fila({ status: 'cancelled', metadata: { provider: 'mercadopago', payment_id: 1, mp_status: 'approved', baja: 'cancelacion' } }));
    await pago(aprobado(1, PAGADO));
    expect(premium.fila.status).toBe('cancelled');
    expect(premium.escrituras).toEqual([]);
  });
});

describe('Mercado Pago: pausa, baja y reactivación', () => {
  it.each(['paused', 'cancelled'])('%s sobre activo: conserva tier, metadata y lo pagado', async (estado) => {
    base(fila({ metadata: { provider: 'mercadopago', payment_id: 1, plan_nombre: 'x' } }));
    await aplicarPreapproval(h.admin, 'u1', 'pro_solo', pa(estado));
    expect(premium.fila).toMatchObject({ status: 'cancelled', tier: 'pro_solo', current_period_end: FIN, last_payment_at: PAGADO });
    expect(premium.fila.metadata).toMatchObject({ plan_nombre: 'x', payment_id: 1, baja: estado === 'paused' ? 'pausa' : 'cancelacion' });
    expect(planVivo(premium.fila)).toBe(true);
  });

  it.each(['paused', 'cancelled'])('%s de otro preapproval con plan del Hub: no cambia nada', async (estado) => {
    base(fila({ mp_preapproval_id: 'viejo', metadata: { provider: 'wompi-hub', hub_evento_id: 'e1' } }));
    await aplicarPreapproval(h.admin, 'u1', 'pro_solo', pa(estado));
    expect(premium.escrituras).toEqual([]);
  });

  it('pausa sobre mora: sigue sin acceso', async () => {
    base(fila({ status: 'past_due' }));
    await aplicarPreapproval(h.admin, 'u1', 'pro_solo', pa('paused'));
    expect(premium.fila.status).toBe('past_due');
  });

  it('authorized tras pausa vigente vuelve a activo con la misma fecha', async () => {
    base(fila({ status: 'cancelled', metadata: { provider: 'mercadopago', baja: 'pausa', baja_en: '2026-12-15T00:00:00Z' } }));
    await aplicarPreapproval(h.admin, 'u1', 'pro_solo', pa('authorized'));
    expect(premium.fila).toMatchObject({ status: 'active', current_period_end: FIN });
  });

  it.each([['pausa vencida', 'pausa', VENCIDO], ['baja vigente', 'cancelacion', {}]])(
    'authorized tras %s: no se reactiva', async (_n, baja, extra) => {
      base(fila({ status: 'cancelled', metadata: { provider: 'mercadopago', baja }, ...extra }));
      await aplicarPreapproval(h.admin, 'u1', 'pro_solo', pa('authorized'));
      expect(premium.fila.status).toBe('cancelled');
    });
});

describe('mp-subscribe: un intento abandonado no pisa un plan vivo (V7)', () => {
  const abrir = async () => {
    redFalsa(vi, [['api.mercadopago.com/preapproval', () => ({ id: 'nuevo', init_point: 'https://mp.test/x' })]]);
    const res = fakeRes();
    await mpSubscribe(req({ tier: 'pro_solo' }, { authorization: 'Bearer t' }), res);
    return res;
  };

  it.each([['activo', {}], ['cancelado vigente', { status: 'cancelled' }],
    ['en pausa vigente', { status: 'cancelled', metadata: { provider: 'mercadopago', baja: 'pausa' } }]])(
    '%s: conserva plan, fecha e id', async (_n, extra) => {
      const f = fila(extra);
      base(f);
      expect((await abrir()).statusCode).toBe(200);
      expect(premium.fila).toMatchObject({ tier: f.tier, status: f.status, mp_preapproval_id: 'pre1', current_period_end: FIN });
      expect(premium.fila.metadata.mp_pendiente.id).toBe('nuevo');
    });

  it.each([['cancelado vencido', 'cancelled'], ['pausado vencido', 'cancelled']])('%s: puede comprar otra vez', async (_n, status) => {
    base(fila({ status, ...VENCIDO }));
    expect((await abrir()).statusCode).toBe(200);
    expect(premium.fila).toMatchObject({ status: 'pending', mp_preapproval_id: 'nuevo' });
  });

  it.each([[23, 409], [25, 200]])('autorizado hace %i h sin primer pago: %i', async (horas, status) => {
    base(fila({ tier: 'free', status: 'pending', metadata: { mp_pendiente: { id: 'x', autorizado_en: new Date(AHORA - horas * 3600_000).toISOString() } } }));
    const res = await abrir();
    expect(res.statusCode).toBe(status);
    if (status === 409) expect(res.body.error).toMatch(/ya autorizaste un pago/);
  });
});

describe('botón Gestionar o cancelar (Mercado Pago)', () => {
  const cancelar = async () => {
    const res = fakeRes();
    await portal(req({}, { authorization: 'Bearer t' }), res);
    return res;
  };

  it('cancela de verdad en Mercado Pago', async () => {
    base(fila());
    const red = redFalsa(vi, [['/preapproval/pre1', (_u, o) => (o.method === 'PUT' ? pa('cancelled') : pa('authorized'))]]);
    expect((await cancelar()).body).toMatchObject({ ok: true, cancelado: true });
    expect(red.mock.calls.filter(([, o]) => o.method === 'PUT')).toHaveLength(1);
    expect(premium.fila).toMatchObject({ status: 'cancelled', current_period_end: FIN });
  });

  it.each([['el PUT falla', (o) => (o.method === 'PUT' ? new Response('{}', { status: 500 }) : pa('authorized'))],
    ['la suscripción anotada nunca se autorizó', () => pa('pending')]])('%s: lo dice y ofrece la vía manual', async (_n, mp) => {
    base(fila());
    redFalsa(vi, [['/preapproval/pre1', (_u, o) => mp(o)]]);
    const res = await cancelar();
    expect(res.statusCode).toBe(502);
    expect(res.body.error).toMatch(/Mercado Pago.*Suscripciones/s);
    expect(premium.escrituras).toEqual([]);
  });

  it('plan del Hub sin suscripción de Mercado Pago: 409 sin llamar a Mercado Pago', async () => {
    base(fila({ mp_preapproval_id: null, metadata: { provider: 'wompi-hub' } }));
    expect((await cancelar()).statusCode).toBe(409);
    expect(fetch).not.toHaveBeenCalled();
  });

  // Seguridad C (B-1): la de Mercado Pago que quedó debajo del Hub también se cancela.
  it('plan del Hub con Mercado Pago debajo: la cancela y no toca el plan del Hub', async () => {
    base(fila({ metadata: { provider: 'wompi-hub' } }));
    const red = redFalsa(vi, [['/preapproval/pre1', (_u, o) => (o.method === 'PUT' ? pa('cancelled') : pa('authorized'))]]);
    expect((await cancelar()).statusCode).toBe(200);
    expect(red.mock.calls.filter(([, o]) => o.method === 'PUT')).toHaveLength(1);
    expect(premium.fila).toMatchObject({ tier: 'pro_solo', status: 'active', current_period_end: FIN });
  });
});

describe('Hub: cancelada, pausada y reactivada', () => {
  const aviso = (evento, extra = {}) => ({
    evento, evento_id: 'ev1', app_slug: 'w-planner', cliente_email: 'Owner@QA.test', suscripcion_id: 's1',
    fecha: '2026-12-20T10:00:00Z', ...extra,
  });
  const enviar = async (payload, { duenos = [], usuario = 'u1', reclamo = 'claimed', fallaHecho = false } = {}) => {
    h.admin = fakeDb((op) => {
      if (op.rpc === 'hub_reclamar_evento') return { data: reclamo };
      if (op.rpc === 'get_user_id_by_email') return { data: usuario };
      if (op.table === 'hub_suscripcion_hechos' && op.op === 'select') return { data: duenos };
      if (op.table === 'hub_suscripcion_hechos' && fallaHecho) return { error: { message: 'x' } };
      return undefined;
    });
    const res = fakeRes();
    await hub(reqHub(payload, 'secreto-hub-doble'), res);
    return { res, hechos: h.admin.ops.filter((o) => o.table === 'hub_suscripcion_hechos' && o.op === 'upsert').map((o) => o.payload),
      tocaPlan: h.admin.ops.some((o) => o.table === 'users_premium'), ops: h.admin.ops };
  };

  it.each([['suscripcion.cancelada', 'cancelacion'], ['suscripcion.pausada', 'pausa'], ['suscripcion.reactivada', 'reactivacion']])(
    '%s se anota como %s y no escribe la fila', async (evento, tipo) => {
      const r = await enviar(aviso(evento));
      expect(r.res.statusCode).toBe(200);
      expect(r.hechos).toMatchObject([{ user_id: 'u1', tipo, suscripcion_id: 's1', evento_id: 'ev1' }]);
      expect(r.tocaPlan).toBe(false);
    });

  it('pausa por mora no se anota', async () => {
    const r = await enviar(aviso('suscripcion.pausada', { motivo: 'morosidad' }));
    expect(r.res.statusCode).toBe(200);
    expect(r.hechos).toEqual([]);
  });

  it('sin correo se resuelve por la suscripción conocida', async () => {
    const r = await enviar(aviso('suscripcion.pausada', { cliente_email: undefined }), { duenos: [{ user_id: 'u9' }, { user_id: 'u9' }] });
    expect(r.hechos).toMatchObject([{ user_id: 'u9' }]);
  });

  it('sin correo y suscripción desconocida: aparcado, sin datos personales', async () => {
    const r = await enviar(aviso('suscripcion.pausada', { cliente_email: undefined }));
    expect(r.res.body).toMatchObject({ ok: true, parked: 'cliente_email_ausente' });
    expect(r.ops.some((o) => o.table === 'hub_eventos_sin_resolver')).toBe(true);
  });

  it('si no se puede anotar: 500 y se libera el candado', async () => {
    const r = await enviar(aviso('suscripcion.cancelada'), { fallaHecho: true });
    expect(r.res.statusCode).toBe(500);
    expect(r.ops.some((o) => o.rpc === 'hub_revertir_evento')).toBe(true);
  });

  it('repetido: 200 sin anotar otra vez', async () => {
    const r = await enviar(aviso('suscripcion.cancelada'), { reclamo: 'duplicate' });
    expect(r.res.body).toMatchObject({ duplicate: true });
    expect(r.hechos).toEqual([]);
  });

  it('cobro: acceso_hasta manda sobre proximo_cobro', async () => {
    const r = await enviar(aviso('suscripcion.cobrada', { plan_codigo: 'pro', acceso_hasta: '2027-01-15T00:00:00Z', proximo_cobro: '2027-02-01T00:00:00Z' }));
    const escrita = r.ops.find((o) => o.table === 'users_premium').payload;
    expect(escrita).toMatchObject({ current_period_end: '2027-01-15T00:00:00Z', metadata: { hub_suscripcion_id: 's1' } });
  });
});

describe('piezas comunes', () => {
  it.each([
    ['2026-12-10T15:00:00Z', '2027-01-11T04:59:59.000Z'],
    ['2026-12-11T02:00:00Z', '2027-01-11T04:59:59.000Z'], // todavía 10-dic en Colombia
    ['2027-01-31T15:00:00Z', '2027-03-01T04:59:59.000Z'], // 28-feb
  ])('finPeriodoPagado(%s)', (cobro, fin) => expect(finPeriodoPagado(cobro).toISOString()).toBe(fin));

  it('B10: secretos de longitud distinta no lanzan', () => {
    expect(secretoValido('a', 'abc')).toBe(false);
    expect(secretoValido('abcd', 'abc')).toBe(false);
    expect(secretoValido(undefined, 'abc')).toBe(false);
    expect(secretoValido('abc', 'abc')).toBe(true);
  });
});
