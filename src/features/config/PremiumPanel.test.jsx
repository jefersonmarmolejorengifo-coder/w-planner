// @vitest-environment jsdom
// Seguridad E, punto 9: D-3 (se nombra y se puede cancelar lo que sigue vivo), D-7 y defecto QA 5.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import PremiumPanel from './PremiumPanel.jsx';

const estado = vi.hoisted(() => ({ cap: null, fila: null }));
vi.mock('../../ui/ConfirmDialog', () => ({ useConfirm: () => async () => true }));
vi.mock('../../lib/authHeaders', () => ({ getAuthJsonHeaders: async () => ({}) }));
vi.mock('../../supabaseClient', () => ({ supabase: {
  auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
  rpc: () => ({ single: async () => ({ data: estado.cap }) }),
  from: (tabla) => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: tabla === 'users_premium' ? estado.fila : { id: 1, owner_id: 'u1', ia_enabled: false } }) }) }) }),
} }));

const dia = (d) => new Date(Date.now() + d * 86_400_000).toISOString();
const cap = (tier) => ({ tier, status: 'active', display_name: tier, ia_current: 0, ia_max: 1, total_current: 1, total_max: 4, can_enable_more: true });
const mp = (extra = {}) => ({ tier: 'pro_solo', status: 'active', mp_preapproval_id: 'pre1', last_payment_at: dia(-2), current_period_end: dia(28), metadata: { provider: 'mercadopago' }, ...extra });
const bajaMp = mp({ status: 'cancelled', metadata: { provider: 'mercadopago', baja: 'cancelacion' } });
const hub = (meta = {}, extra = {}) => ({ tier: 'pro_power', status: 'active', mp_preapproval_id: null, last_payment_at: dia(-1), current_period_end: dia(29), metadata: { provider: 'wompi-hub', ...meta }, ...extra });

const MP_COBRA = /suscripción en Mercado Pago que puede seguir cobrándote/;
const HUB_COBRA = /suscripción (en pausa en|de) Soft a Tu Medida/;

async function pintar({ tier, fila, vivas, status = 'active' }) {
  estado.cap = { ...cap(tier), status }; estado.fila = fila;
  vi.stubGlobal('fetch', vi.fn(async () => { if (!vivas) throw new TypeError('sin red'); return { json: async () => vivas }; }));
  const { container } = render(<PremiumPanel projectId={1} />);
  await screen.findByText(/^Plan /);
  return {
    texto: () => container.textContent,
    botones: () => screen.queryAllByRole('button').map((b) => b.textContent.replace('↗', '')).filter((t) => /Cancelar|Gestionar/.test(t)),
  };
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const SIN_COMPROBAR = [['sin red', null], ['null', { mp_viva: null, hub_viva: null }], ['campos ausentes', { url: 'x' }]];

describe('D-3: Mercado Pago debajo de un plan del Hub', () => {
  const fila = () => hub({ mp_debajo: mp() }, { mp_preapproval_id: 'pre1' });
  it.each(SIN_COMPROBAR)('%s: decide la fila, se nombra y se puede cancelar', async (_n, vivas) => {
    const p = await pintar({ tier: 'pro_power', fila: fila(), vivas });
    expect(p.texto()).toMatch(MP_COBRA);
    expect(p.botones()).toEqual(['Cancelar la de Mercado Pago', 'Gestionar o cancelar mi plan']);
  });
  it('mp_viva: true manda aunque la fila no la muestre', async () => {
    const p = await pintar({ tier: 'pro_power', fila: hub(), vivas: { mp_viva: true, hub_viva: true } });
    expect(p.texto()).toMatch(MP_COBRA);
    expect(p.botones()).toContain('Cancelar la de Mercado Pago');
  });
  it('mp_viva: true sin ningún plan vigente también se puede cancelar', async () => {
    const p = await pintar({ tier: 'free', fila: mp({ tier: 'free', status: 'past_due' }), vivas: { mp_viva: true, hub_viva: false } });
    expect(p.texto()).toMatch(/Tienes una suscripción en Mercado Pago/);
    expect(p.botones()).toEqual(['Cancelar mi plan']);
  });
});

describe('D-3: el Hub junto a un plan de Mercado Pago o sin plan vigente', () => {
  it('hub_viva: true con MP como plan: se nombra y ofrece su panel', async () => {
    const p = await pintar({ tier: 'pro_solo', fila: mp(), vivas: { mp_viva: true, hub_viva: true } });
    expect(p.texto()).toMatch(HUB_COBRA);
    expect(p.botones()).toEqual(['Cancelar mi plan', 'Gestionar o cancelar mi plan']);
  });
  it('hub_viva: false: ni texto ni botón del Hub', async () => {
    const p = await pintar({ tier: 'pro_solo', fila: mp(), vivas: { mp_viva: true, hub_viva: false } });
    expect(p.texto()).not.toMatch(HUB_COBRA);
    expect(p.botones()).toEqual(['Cancelar mi plan']);
  });
  it('Hub vencido sin baja y sin plan: hub_viva: true ofrece su panel', async () => {
    const p = await pintar({ tier: 'free', fila: hub({}, { current_period_end: dia(-20), last_payment_at: dia(-50) }), vivas: { mp_viva: false, hub_viva: true } });
    expect(p.texto()).toMatch(HUB_COBRA);
    expect(p.botones()).toEqual(['Gestionar o cancelar mi plan']);
  });
  it.each(SIN_COMPROBAR)('%s: el Hub de debajo sin baja se nombra por la fila', async (_n, vivas) => {
    const p = await pintar({ tier: 'pro_solo', fila: mp({ metadata: { provider: 'mercadopago', hub_debajo: { tier: 'pro_solo', status: 'active', current_period_end: dia(5) } } }), vivas });
    expect(p.texto()).toMatch(HUB_COBRA);
    expect(p.botones()).toContain('Gestionar o cancelar mi plan');
  });
});

describe('D-7: Mercado Pago con la baja anotada', () => {
  it.each([...SIN_COMPROBAR, ['mp_viva: false', { mp_viva: false, hub_viva: true }]])('%s: no dice que MP pueda cobrar ni ofrece cancelarlo', async (_n, vivas) => {
    for (const debajo of [bajaMp, { ...bajaMp, current_period_end: dia(-40), last_payment_at: dia(-70) }]) {
      const p = await pintar({ tier: 'pro_power', fila: hub({ mp_debajo: debajo }, { mp_preapproval_id: 'pre1' }), vivas });
      expect(p.texto()).not.toMatch(MP_COBRA);
      expect(p.botones()).toEqual(['Gestionar o cancelar mi plan']);
      cleanup();
    }
  });
});

it('IA apagada: avisa que tampoco salen los informes programados (api/cron.js)', async () => {
  const p = await pintar({ tier: 'pro_power', fila: hub(), vivas: { mp_viva: false, hub_viva: true } });
  expect(p.texto()).toMatch(/Inactiva\. No se generan reportes IA, tampoco los programados/);
});

describe('QA 5: lo cancelado no es lo vigente', () => {
  const fila = () => mp({ tier: 'free', status: 'cancelled', mp_preapproval_id: 'pre2',
    metadata: { provider: 'mercadopago', baja: 'cancelacion', hub_debajo: { tier: 'pro_solo', status: 'active', current_period_end: dia(20) } } });
  it.each([...SIN_COMPROBAR, ['respuesta completa', { mp_viva: false, hub_viva: true }]])('%s: con el Hub activo no dice "Cancelaste tu plan"', async (_n, vivas) => {
    const p = await pintar({ tier: 'pro_solo', fila: fila(), vivas });
    expect(p.texto()).not.toMatch(/Cancelaste tu plan/);
    expect(p.texto()).toMatch(/Suscripción activa/);
    expect(p.botones()).toContain('Gestionar o cancelar mi plan');
  });
  it('lo vigente es el propio plan cancelado: sí lo dice', async () => {
    const p = await pintar({ tier: 'pro_solo', fila: bajaMp, vivas: { mp_viva: false, hub_viva: false } });
    expect(p.texto()).toMatch(/Cancelaste tu plan: lo conservas hasta el/);
    expect(p.botones()).toEqual([]);
  });
});

describe('B1: el estado del plan se lee en español', () => {
  it.each([['active', 'activo'], ['past_due', 'pago pendiente'], ['pending', 'pendiente'], ['cancelled', 'cancelado'], ['en_revision', 'en_revision']])('%s → %s', async (status, visto) => {
    const p = await pintar({ tier: 'pro_power', fila: hub(), vivas: { mp_viva: false, hub_viva: true }, status });
    expect(p.texto()).toContain(`Estado: ${visto} ·`);
  });
});
