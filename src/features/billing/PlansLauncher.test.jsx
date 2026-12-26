// @vitest-environment jsdom
// Seguridad E, punto 8 (D-2): con el pago del Hub encendido solo se abre si el servidor dice mp_viva: false.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import PlansLauncher from './PlansLauncher.jsx';

const toast = vi.hoisted(() => vi.fn());
vi.mock('../../ui/Toast', () => ({ useToast: () => toast }));
vi.mock('../../hooks/useReferralCapture', () => ({ getReferralCode: () => null }));
vi.mock('../../lib/authHeaders', () => ({ getAuthJsonHeaders: async () => ({ Authorization: 'Bearer doble' }) }));
vi.mock('../../supabaseClient', () => ({ supabase: {
  rpc: () => ({ single: async () => ({ data: { tier: 'free' } }) }),
  auth: { getUser: async () => ({ data: { user: { email: 'qa@qa.test' } } }) },
} }));
vi.mock('./PlanSelectionModal', () => ({ default: ({ onSubscribe }) => <button onClick={() => onSubscribe('pro_power')}>elegir</button> }));

const assign = vi.fn();
const responde = (cuerpo, status = 200) => vi.fn(async () => ({ ok: status < 400, status, json: async () => cuerpo }));
const comprar = async () => {
  render(<PlansLauncher />);
  fireEvent.click(screen.getByTitle('Ver planes y mejorar'));
  fireEvent.click(await screen.findByText('elegir'));
};

beforeEach(() => {
  toast.mockClear(); assign.mockClear();
  vi.stubGlobal('location', { origin: 'http://localhost', assign, search: '' });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('PlansLauncher con el pago del Hub encendido', () => {
  beforeEach(() => vi.stubEnv('VITE_WOMPI_CHECKOUT_ENABLED', 'true'));

  it('con MP vivo no abre el pago y dice que primero cancele desde su plan', async () => {
    vi.stubGlobal('fetch', responde({ url: 'x', mp_viva: true, hub_viva: false }));
    await comprar();
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(toast.mock.calls[0][0]).toMatch(/Mercado Pago.*cancélala desde tu plan/);
    expect(toast.mock.calls[0][1]).toEqual({ type: 'error', fijo: true });
    expect(assign).not.toHaveBeenCalled();
  });

  it.each([
    ['null', responde({ mp_viva: null, hub_viva: null })],
    ['campo ausente', responde({ url: 'x' })],
    ['401 sin el campo', responde({ error: 'no' }, 401)],
    ['cuerpo que no es JSON', vi.fn(async () => ({ json: async () => { throw new SyntaxError('html'); } }))],
    ['sin red', vi.fn(async () => { throw new TypeError('Failed to fetch'); })],
  ])('sin poder comprobarlo (%s) no abre el pago y pide reintentar', async (_n, doble) => {
    vi.stubGlobal('fetch', doble);
    await comprar();
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(toast.mock.calls[0][0]).toMatch(/[Ii]ntenta de nuevo/);
    expect(toast.mock.calls[0][1].fijo).not.toBe(true);
    expect(assign).not.toHaveBeenCalled();
  });

  it('una respuesta que no llega se corta a los 8 s y no abre el pago', async () => {
    const corte = new AbortController();
    const plazo = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(corte.signal);
    vi.stubGlobal('fetch', vi.fn((_u, o) => new Promise((_ok, no) => o.signal.addEventListener('abort', () => no(new DOMException('plazo', 'TimeoutError'))))));
    await comprar();
    await waitFor(() => expect(plazo).toHaveBeenCalledWith(8000));
    corte.abort();
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(assign).not.toHaveBeenCalled();
  });

  it('mp_viva: false deja comprar', async () => {
    vi.stubGlobal('fetch', responde({ url: 'x', mp_viva: false, hub_viva: false }));
    await comprar();
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    expect(assign.mock.calls[0][0]).toMatch(/^https:\/\/panel\.softatumedida\.com\/checkout\/w-planner\/propower\?/);
    expect(toast).not.toHaveBeenCalled();
  });

  // El 503 con mp_viva dice que al servidor le falta la configuración del Hub; sin su secreto, el
  // aviso del cobro se rechaza: se pagaría sin recibir el plan (pasarela-wompi.md, punto 2).
  it('un 503 por falta de configuración del Hub no abre el pago, avisa y lo registra', async () => {
    const registro = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', responde({ error: 'sin panel', mp_viva: false, hub_viva: false }, 503));
    await comprar();
    await waitFor(() => expect(toast.mock.calls.length + assign.mock.calls.length).toBeGreaterThan(0));
    expect(assign).not.toHaveBeenCalled();
    expect(toast.mock.calls[0][1]).toEqual({ type: 'error', fijo: false });
    expect(registro).toHaveBeenCalled();
  });
});

describe('PlansLauncher con el pago del Hub apagado', () => {
  it('no consulta el portal y el 409 de la API se lee en pantalla', async () => {
    vi.stubEnv('VITE_WOMPI_CHECKOUT_ENABLED', 'false');
    const doble = responde({ error: 'ya tienes un plan' }, 409);
    vi.stubGlobal('fetch', doble);
    await comprar();
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(doble.mock.calls.map((c) => c[0])).toEqual(['/api/mp-subscribe']);
    expect(toast.mock.calls[0][0]).toContain('ya tienes un plan');
    expect(assign).not.toHaveBeenCalled();
  });
});
