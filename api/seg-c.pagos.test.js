// Seguridad C: dos suscripciones a la vez, devoluciones y esperas (contrato, puntos 1, 2 y 6).
// Mercado Pago es un doble con memoria; los avisos se prueban en todos los órdenes y repetidos. Sin red.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fakeDb, fakeRes, req, reqMp, redFalsa, tablaPremium } from '../supabase/tests/dobles.js';

const h = vi.hoisted(() => ({ admin: null }));
vi.mock('./_supabase.js', async (orig) => ({ ...(await orig()), createAdminClient: () => h.admin }));
vi.mock('./_auth.js', async (orig) => ({
  ...(await orig()),
  createAdminClient: () => h.admin,
  getAuthenticatedUser: async () => ({ id: 'u1', email: 'owner@qa.test' }),
}));

const { default: mpWebhook } = await import('./mp-webhook.js');
const { default: mpSubscribe } = await import('./mp-subscribe.js');
const { default: portal } = await import('./subscription-portal.js');
const { planVivo } = await import('./_auth.js');

const AHORA = new Date('2026-12-23T15:00:00Z');
const PAGADO = '2026-12-10T15:00:00.000Z';
const FIN = '2027-01-11T04:59:59.000Z';

let premium, mp, pagos, red, n;
const sub = (id, tier, extra = {}) => ({ id, status: 'authorized', external_reference: `u1:${tier}`, date_created: '2026-12-01T00:00:00Z', ...extra });
const puts = () => red.mock.calls.filter(([, o]) => o?.method === 'PUT').map(([u]) => String(u).split('/').pop());

function mundo(inicial, { caidas = [] } = {}) {
  premium = tablaPremium(inicial);
  h.admin = fakeDb((op) => (op.rpc === 'check_rate_limit' ? { data: true } : premium.responder(op)));
  red = redFalsa(vi, [
    ['/authorized_payments/', () => new Response('{}', { status: 404 })],
    ['/v1/payments/', (u) => pagos[u.split('/').pop()]],
    ['api.mercadopago.com/preapproval/', (u, o) => {
      const id = u.split('/').pop();
      if (!mp[id]) return new Response('{}', { status: 404 });
      if (o.method === 'PUT') {
        if (caidas.includes(id)) return new Response('{}', { status: 500 });
        mp[id] = { ...mp[id], status: 'cancelled' };
      }
      return structuredClone(mp[id]);
    }],
    ['api.mercadopago.com/preapproval', () => ({ id: 'nuevo', init_point: 'https://mp.test/x' })],
  ]);
  return caidas;
}

const avisar = async (tipo, id, reqId = `r${n++}`) => {
  const res = fakeRes();
  await mpWebhook(reqMp(tipo, String(id), 'secreto-doble', reqId), res);
  return res;
};
const aprobado = (id, preapproval, tier, fecha) => (pagos[id] = { id, preapproval_id: preapproval, external_reference: `u1:${tier}`, status: 'approved', date_approved: fecha, date_created: fecha, transaction_amount: 0 });

const viva = (extra = {}) => ({
  user_id: 'u1', tier: 'pro_solo', status: 'active', mp_preapproval_id: 'pre1', last_payment_at: PAGADO, current_period_end: FIN,
  metadata: { provider: 'mercadopago', payment_id: 1, mp_status: 'approved' }, ...extra,
});
const conCompra = (id, tier, extra = {}) => viva({ metadata: {
  provider: 'mercadopago', payment_id: 1, mp_status: 'approved',
  mp_intentos: [{ id, tier, creado_en: AHORA.toISOString() }], mp_pendiente: { id, tier, creado_en: AHORA.toISOString() }, target_tier: tier,
}, ...extra });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(AHORA);
  vi.stubEnv('MP_ACCESS_TOKEN', 'doble');
  vi.stubEnv('VITE_WOMPI_CHECKOUT_ENABLED', 'false'); // mp-subscribe solo opera como respaldo
  vi.stubEnv('MP_WEBHOOK_SECRET', 'secreto-doble');
  vi.stubEnv('HUB_WEBHOOK_URL', '');
  for (const m of ['log', 'warn', 'error']) vi.spyOn(console, m).mockImplementation(() => {});
  n = 0; pagos = {}; mp = { pre1: sub('pre1', 'pro_solo') };
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const permutar = (a) => (a.length < 2 ? [a] : a.flatMap((x, i) => permutar([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p])));
const conRepetidos = (orden) => [['simple', orden], ['todo dos veces', [...orden, ...orden]], ['cada uno doble', orden.flatMap((e) => [e, e])]];

describe('B-1: la compra nueva cancela la anterior', () => {
  const preparar = () => {
    mp.pre2 = sub('pre2', 'pro_power', { date_created: '2026-12-23T14:00:00Z' });
    aprobado(2, 'pre2', 'pro_power', '2026-12-23T14:30:00.000Z');
    aprobado(3, 'pre1', 'pro_solo', '2026-12-23T14:45:00.000Z'); // la vieja cobra después que la nueva
  };

  it('avisos de ambas en cualquier orden y repetidos: queda la nueva, la vieja cancelada y la nueva intacta', async () => {
    const malos = [];
    let corridas = 0;
    for (const orden of permutar([['subscription_preapproval', 'pre2'], ['payment', 2], ['payment', 3], ['subscription_preapproval', 'pre1']])) {
      for (const [modo, eventos] of conRepetidos(orden)) {
        mp = { pre1: sub('pre1', 'pro_solo') }; pagos = {}; preparar();
        mundo(conCompra('pre2', 'pro_power'));
        const codigos = [];
        for (const [t, id] of eventos) codigos.push((await avisar(t, id)).statusCode);
        const f = premium.fila;
        const obtenido = `${codigos.every((c) => c === 200)}/${f.tier}/${f.status}/${f.mp_preapproval_id}/pre1=${mp.pre1.status}/pre2=${mp.pre2.status}/${planVivo(f)}`;
        if (obtenido !== 'true/pro_power/active/pre2/pre1=cancelled/pre2=authorized/true') malos.push(`${modo} ${orden.map((e) => e.join(':')).join(',')} → ${obtenido}`);
        corridas++;
      }
    }
    expect(corridas).toBe(72);
    expect(malos).toEqual([]);
  });

  it.each([['el PUT falla', false], ['la consulta falla', true]])('MP caído (%s): 500, queda la constancia y el reintento la completa', async (_n, todo) => {
    preparar();
    const caidas = mundo(conCompra('pre2', 'pro_power'), { caidas: ['pre1'] });
    if (todo) {
      const antes = globalThis.fetch;
      let caida = true;
      vi.stubGlobal('fetch', (u, o) => (caida && String(u).includes('/preapproval/pre1') ? Promise.reject(new Error('sin red')) : antes(u, o)));
      expect((await avisar('payment', 2, 'mismo')).statusCode).toBe(500);
      caida = false;
    } else {
      expect((await avisar('payment', 2, 'mismo')).statusCode).toBe(500);
    }
    expect(premium.fila).toMatchObject({ tier: 'pro_power', mp_preapproval_id: 'pre2' });
    expect(premium.fila.metadata.mp_retiradas).toEqual({ pre1: 'falta' });
    caidas.length = 0;
    expect((await avisar('payment', 2, 'mismo')).statusCode).toBe(200);
    expect(mp.pre1.status).toBe('cancelled');
    expect(premium.fila.metadata.mp_retiradas).toEqual({ pre1: 'cancelada' });
    expect(premium.fila).toMatchObject({ tier: 'pro_power', status: 'active' });
  });

  it('404 al cancelar la anterior: 200 y queda cancelada', async () => {
    preparar(); delete mp.pre1;
    mundo(conCompra('pre2', 'pro_power'));
    expect((await avisar('payment', 2)).statusCode).toBe(200);
    expect(premium.fila.metadata.mp_retiradas).toEqual({ pre1: 'cancelada' });
  });

  it('subir y bajar dos veces seguidas: solo la última sigue viva y manda su plan', async () => {
    const tiers = ['pro_power', 'pro_solo', 'pro_power', 'pro_solo'];
    mundo(viva());
    for (const [i, tier] of tiers.entries()) {
      const id = `p${i + 2}`;
      mp[id] = sub(id, tier);
      vi.setSystemTime(new Date(AHORA.getTime() + i * 3600_000));
      const res = fakeRes();
      red.mockImplementationOnce(async () => new Response(JSON.stringify({ id, init_point: 'https://mp.test/x' }), { status: 200 }));
      await mpSubscribe(req({ tier }, { authorization: 'Bearer t' }), res);
      expect(res.statusCode).toBe(200);
      aprobado(10 + i, id, tier, new Date().toISOString());
      expect((await avisar('payment', 10 + i)).statusCode).toBe(200);
      expect(premium.fila).toMatchObject({ tier, status: 'active', mp_preapproval_id: id });
    }
    expect(Object.entries(mp).filter(([, s]) => s.status === 'authorized').map(([id]) => id)).toEqual(['p5']);
  });

  it('dos pagos abiertos y aprobado el primero: se cancela la anterior, no la otra compra abierta', async () => {
    mp.a = sub('a', 'pro_power'); mp.b = sub('b', 'pro_solo', { status: 'pending' });
    aprobado(2, 'a', 'pro_power', '2026-12-23T14:30:00.000Z');
    mundo(viva({ metadata: { provider: 'mercadopago', payment_id: 1, mp_intentos: [{ id: 'a', tier: 'pro_power' }, { id: 'b', tier: 'pro_solo' }] } }));
    expect((await avisar('payment', 2)).statusCode).toBe(200);
    expect(premium.fila).toMatchObject({ tier: 'pro_power', mp_preapproval_id: 'a' });
    expect(puts()).toEqual(['pre1']);
    expect(mp.a.status).toBe('authorized');
  });

  it('los dos primeros pagos aprobados: queda exactamente una viva', async () => {
    for (const orden of [[2, 3], [3, 2]]) {
      mp = { pre1: sub('pre1', 'pro_solo'), a: sub('a', 'pro_power'), b: sub('b', 'pro_solo') }; pagos = {};
      aprobado(2, 'a', 'pro_power', '2026-12-23T14:30:00.000Z');
      aprobado(3, 'b', 'pro_solo', '2026-12-23T14:40:00.000Z');
      mundo(viva({ metadata: { provider: 'mercadopago', payment_id: 1, mp_intentos: [{ id: 'a', tier: 'pro_power' }, { id: 'b', tier: 'pro_solo' }] } }));
      for (const id of orden) expect((await avisar('payment', id)).statusCode).toBe(200);
      const vivas = Object.entries(mp).filter(([, s]) => s.status === 'authorized').map(([id]) => id);
      expect(vivas).toEqual([premium.fila.mp_preapproval_id]);
    }
  });
});

describe('B-1: Cancelar cancela todas', () => {
  const cancelar = async () => {
    const res = fakeRes();
    await portal(req({}, { authorization: 'Bearer t' }), res);
    return res;
  };
  const dos = () => viva({ tier: 'pro_power', mp_preapproval_id: 'pre2', metadata: { provider: 'mercadopago', payment_id: 2, mp_retiradas: { pre1: 'falta' } } });

  it('las dos se cancelan y conserva lo pagado', async () => {
    mp.pre2 = sub('pre2', 'pro_power');
    mundo(dos());
    const res = await cancelar();
    expect(res.body).toEqual({ ok: true, cancelado: true });
    expect([mp.pre1.status, mp.pre2.status]).toEqual(['cancelled', 'cancelled']);
    expect(premium.fila).toMatchObject({ status: 'cancelled', tier: 'pro_power', current_period_end: FIN });
    expect(planVivo(premium.fila)).toBe(true);
  });

  it('si una falla: 502, dice cuál y no promete que no habrá más cobros', async () => {
    mp.pre2 = sub('pre2', 'pro_power');
    mundo(dos(), { caidas: ['pre1'] });
    const res = await cancelar();
    expect(res.statusCode).toBe(502);
    expect(res.body.faltan).toEqual([{ via: 'mercadopago', id: 'pre1', plan: expect.any(String) }]);
    expect(res.body.error).toContain('pre1');
    expect(res.body.error).not.toMatch(/no se te (volverá a )?cobrar/i);
    expect(mp.pre2.status).toBe('cancelled');
    expect(premium.fila.metadata.mp_retiradas.pre1).toBe('falta');
  });

  it('con plan del Hub encima: cancela la de Mercado Pago de debajo, no toca el plan del Hub y dice que falta la suya', async () => {
    mundo(viva({ tier: 'pro_power', current_period_end: '2027-02-01T04:59:59.000Z', metadata: {
      provider: 'wompi-hub', hub_evento_id: 'e1',
      mp_debajo: { tier: 'pro_solo', status: 'active', current_period_end: FIN, last_payment_at: PAGADO, mp_preapproval_id: 'pre1', metadata: { provider: 'mercadopago', payment_id: 1 } },
    } }));
    const res = await cancelar();
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ ok: true, cancelado: false, faltan: [{ via: 'hub' }] });
    expect(mp.pre1.status).toBe('cancelled');
    expect(premium.fila).toMatchObject({ tier: 'pro_power', status: 'active', current_period_end: '2027-02-01T04:59:59.000Z' });
    expect(premium.fila.metadata.mp_debajo).toMatchObject({ status: 'cancelled', current_period_end: FIN });
  });
});

describe('B-2: un cobro devuelto no vuelve a contar', () => {
  const abierta = () => ({ user_id: 'u1', tier: 'free', status: 'pending', mp_preapproval_id: 'pre1', last_payment_at: null, current_period_end: null,
    metadata: { mp_intentos: [{ id: 'pre1', tier: 'pro_solo' }], mp_pendiente: { id: 'pre1', tier: 'pro_solo' }, target_tier: 'pro_solo' } });
  const resumen = (fecha, status = 'authorized') => ({ ...sub('pre1', 'pro_solo'), status, summarized: { last_charged_date: fecha, charged_quantity: 1 } });
  const devolver = (status = 'refunded') => ({ ...pagos[2], status });

  it.each(['refunded', 'charged_back'])('%s: aprobado, devuelto y resumen posterior (también de baja) en cualquier orden y repetidos: sin acceso', async (estado) => {
    const malos = [];
    let corridas = 0;
    for (const orden of permutar(['aprobado', 'devuelto', 'resumen', 'baja'])) {
      for (const [modo, eventos] of conRepetidos(orden)) {
        mp = { pre1: resumen('2026-12-10T15:00:02.000Z') }; pagos = {};
        aprobado(2, 'pre1', 'pro_solo', PAGADO);
        const bueno = pagos[2];
        mundo(abierta());
        // MP devuelve el estado actual: desde la devolución, el pago ya no figura aprobado.
        let devuelto = false;
        for (const e of eventos) {
          if (e === 'devuelto') { devuelto = true; }
          pagos[2] = devuelto ? { ...bueno, status: estado } : bueno;
          if (e === 'baja') mp.pre1 = { ...mp.pre1, status: 'cancelled' };
          if (e === 'aprobado' || e === 'devuelto') await avisar('payment', 2);
          else await avisar('subscription_preapproval', 'pre1');
        }
        if (planVivo(premium.fila)) malos.push(`${modo} ${orden.join(',')} → ${premium.fila.tier}/${premium.fila.status}`);
        corridas++;
      }
    }
    expect(corridas).toBe(72);
    expect(malos).toEqual([]);
  });

  const devuelta = async () => {
    mp.pre1 = resumen('2026-12-10T15:00:02.000Z');
    aprobado(2, 'pre1', 'pro_solo', PAGADO);
    mundo(abierta());
    await avisar('payment', 2);
    pagos[2] = devolver();
    await avisar('payment', 2);
    expect(planVivo(premium.fila)).toBe(false);
  };

  it.each([1, 19 * 86_400])('resumen %i s después del cobro devuelto: no cuenta', async (s) => {
    await devuelta();
    mp.pre1 = resumen(new Date(Date.parse(PAGADO) + s * 1000).toISOString());
    vi.setSystemTime(new Date('2027-01-05T00:00:00Z'));
    await avisar('subscription_preapproval', 'pre1');
    expect(planVivo(premium.fila)).toBe(false);
  });

  it('un cobro nuevo de verdad un mes después cuenta por su aviso de pago', async () => {
    await devuelta();
    vi.setSystemTime(new Date('2027-01-10T16:00:00Z'));
    aprobado(3, 'pre1', 'pro_solo', '2027-01-10T15:00:00.000Z');
    await avisar('payment', 3);
    expect(premium.fila).toMatchObject({ status: 'active', last_payment_at: '2027-01-10T15:00:00.000Z' });
    expect(planVivo(premium.fila)).toBe(true);
  });

  it('un cobro nuevo a los 5 días (dentro de la ventana) cuenta por su aviso de pago', async () => {
    await devuelta();
    aprobado(3, 'pre1', 'pro_solo', '2026-12-15T15:00:00.000Z');
    await avisar('payment', 3);
    expect(planVivo(premium.fila)).toBe(true);
  });

  it('un cobro nuevo que solo llega por el resumen, pasado el plazo y sin mora, cuenta', async () => {
    await devuelta();
    premium.fila = { ...premium.fila, tier: 'free', status: 'cancelled' };
    vi.setSystemTime(new Date('2027-01-10T16:00:00Z'));
    mp.pre1 = resumen('2027-01-10T15:00:00.000Z');
    await avisar('subscription_preapproval', 'pre1');
    expect(premium.fila.last_payment_at).toBe('2027-01-10T15:00:00.000Z');
  });
});

describe('B-6: solo rechazado o cancelado quitan la espera', () => {
  const abrir = async () => {
    const res = fakeRes();
    await mpSubscribe(req({ tier: 'pro_solo' }, { authorization: 'Bearer t' }), res);
    // Que el 409 sea por la espera, no por otro motivo.
    if (res.statusCode === 409) expect(res.body.error).toMatch(/ya autorizaste un pago/);
    return res.statusCode;
  };
  const esperando = () => ({ user_id: 'u1', tier: 'free', status: 'pending', mp_preapproval_id: 'pre1',
    metadata: { mp_intentos: [{ id: 'pre1', tier: 'pro_solo', autorizado_en: AHORA.toISOString() }] } });

  it.each([['pending', 409], ['in_process', 409], ['authorized', 409], ['rejected', 200], ['cancelled', 200]])(
    'primer pago %s: nueva compra %i', async (status, codigo) => {
      pagos[5] = { id: 5, preapproval_id: 'pre1', external_reference: 'u1:pro_solo', status, date_created: AHORA.toISOString() };
      mundo(esperando());
      expect((await avisar('payment', 5)).statusCode).toBe(200);
      expect(await abrir()).toBe(codigo);
    });

  it('dos abiertos y autorizado el primero: no se abre un tercero, y el rechazo del otro no quita la espera', async () => {
    mp.a = sub('a', 'pro_solo'); mp.b = sub('b', 'pro_solo');
    pagos[6] = { id: 6, preapproval_id: 'b', external_reference: 'u1:pro_solo', status: 'rejected', date_created: AHORA.toISOString() };
    mundo({ user_id: 'u1', tier: 'free', status: 'pending', mp_preapproval_id: 'b',
      metadata: { mp_intentos: [{ id: 'a', tier: 'pro_solo' }, { id: 'b', tier: 'pro_solo' }], mp_pendiente: { id: 'b', tier: 'pro_solo' } } });
    await avisar('subscription_preapproval', 'a');
    expect(await abrir()).toBe(409);
    await avisar('payment', 6);
    expect(await abrir()).toBe(409);
  });
});
