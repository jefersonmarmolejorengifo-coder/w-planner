// @vitest-environment jsdom
// Wompi por defecto, ronda 2 (QA del contrato wompi-defecto-r2.md, puntos 5 a 7): si la comprobación previa no
// responde un 200 claro no se abre ningún pago, y «Reintentar» hace un solo intento aunque se pulse dos veces.
import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';
import PlansLauncher from './PlansLauncher.jsx';

const toast = vi.hoisted(() => vi.fn());
vi.mock('../../ui/Toast', () => ({ useToast: () => toast }));
vi.mock('../../hooks/useReferralCapture', () => ({ getReferralCode: () => null }));
vi.mock('../../lib/authHeaders', () => ({ getAuthJsonHeaders: async () => ({ Authorization: 'Bearer doble' }) }));
vi.mock('../../supabaseClient', () => ({ supabase: {
  rpc: () => ({ single: async () => ({ data: { tier: 'free' } }) }),
  auth: { getUser: async () => ({ data: { user: { email: 'qa@qa.test' } } }) },
} }));

const VAR = 'VITE_WOMPI_CHECKOUT_ENABLED', PORTAL = '/api/subscription-portal';
const HUB_PRO = /^https:\/\/panel\.softatumedida\.com\/checkout\/w-planner\/pro\?/;
const assign = vi.fn();
let errores, red, responder;
const r = (status, cuerpo) => new Response(status === 204 ? null : typeof cuerpo === 'string' ? cuerpo : JSON.stringify(cuerpo), { status });
const SIRVE = () => r(200, { url: 'x', mp_viva: false, hub_viva: false });
const FALLOS = [
  ['503 sin configuración del Hub', () => r(503, { error: 'x', mp_viva: false, hub_viva: false })],
  ['500 que dice false', () => r(500, { mp_viva: false })], ['502 con HTML', () => r(502, '<html>')],
  ['401', () => r(401, { error: 'x', mp_viva: false })], ['429', () => r(429, { mp_viva: false })],
  ['201', () => r(201, { mp_viva: false })], ['204 vacío', () => r(204)],
  ['sin red', () => { throw new TypeError('Failed to fetch'); }],
  ['plazo vencido', () => { throw new DOMException('tarde', 'TimeoutError'); }],
  ['200 con JSON roto', () => r(200, '{roto')], ['200 vacío', () => r(200, '')], ['200 con null', () => r(200, 'null')],
  ['200 sin el dato', () => r(200, { url: 'x' })], ['200 con mp_viva null', () => r(200, { mp_viva: null })],
  ['200 con "false" de texto', () => r(200, { mp_viva: 'false' })], ['200 con 0', () => r(200, { mp_viva: 0 })],
];
const elegir = async (n = 0) => {
  fireEvent.click(screen.getByTitle('Ver planes y mejorar'));
  await screen.findByRole('dialog');
  fireEvent.click(screen.getAllByRole('button', { name: /^Elegir .*al mes$/ })[n]);
};
const reintentar = () => screen.findByRole('button', { name: 'Reintentar' });
const calma = () => act(() => new Promise((ok) => setTimeout(ok, 30)));

// PlansLauncher carga el modal con lazy(): con la máquina cargada, la primera importación pasaba del segundo que
// espera findByRole. Se precarga aquí, fuera del reloj de los casos.
beforeAll(() => import('./PlanSelectionModal.jsx'), 60_000);

beforeEach(() => {
  toast.mockClear(); assign.mockClear(); red = []; responder = SIRVE;
  vi.stubEnv(VAR, undefined);
  vi.stubGlobal('location', { origin: 'http://localhost', assign, search: '' });
  vi.stubGlobal('fetch', async (u) => { red.push(u); return responder(); });
  errores = vi.spyOn(console, 'error').mockImplementation(() => {});
  render(<PlansLauncher />);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe.each(FALLOS)('comprobación previa: %s', (_n, falla) => {
  it('no abre pago, avisa, lo registra y deja reintentar una sola vez por pulsación', async () => {
    responder = falla;
    await elegir();
    const boton = await reintentar();
    await calma();
    expect(assign).not.toHaveBeenCalled();
    expect(red).toEqual([PORTAL]);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast.mock.calls[0][0]).toMatch(/no abrimos el pago|No se pudo iniciar el pago/);
    // El fallo pasajero nunca deja el aviso fijo; por el `catch` el campo ni viaja.
    expect({ fijo: false, ...toast.mock.calls[0][1] }).toEqual({ type: 'error', fijo: false });
    expect(errores.mock.calls.flat().join(' ')).toContain('[PlansLauncher]');

    responder = SIRVE;
    fireEvent.click(boton); fireEvent.click(boton);
    await waitFor(() => expect(assign).toHaveBeenCalled());
    await calma();
    expect(red).toEqual([PORTAL, PORTAL]);
    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign.mock.calls[0][0]).toMatch(HUB_PRO);
    expect(screen.queryByRole('button', { name: 'Reintentar' })).toBeNull();
  });
});

describe('Reintentar', () => {
  beforeEach(async () => { responder = FALLOS[0][1]; await elegir(); await reintentar(); });

  it('si vuelve a fallar, vuelve a ofrecerlo y sigue sin abrir nada', async () => {
    fireEvent.click(await reintentar());
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(2));
    await reintentar();
    expect(assign).not.toHaveBeenCalled();
    expect(red).toEqual([PORTAL, PORTAL]);
  });

  it('si entre tanto hay una de Mercado Pago viva, manda a cancelarla y no ofrece reintentar', async () => {
    responder = () => r(200, { mp_viva: true });
    fireEvent.click(await reintentar());
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith(expect.stringMatching(/Mercado Pago.*cancélala/), { type: 'error', fijo: true }));
    await calma();
    expect(screen.queryByRole('button', { name: 'Reintentar' })).toBeNull();
    expect(assign).not.toHaveBeenCalled();
  });

  it('mientras reintenta no se puede elegir otro plan: un solo enlace', async () => {
    let soltar;
    responder = () => new Promise((ok) => { soltar = () => ok(SIRVE()); });
    fireEvent.click(await reintentar());
    await waitFor(() => expect(soltar).toBeTypeOf('function'));
    fireEvent.click(screen.getByTitle('Ver planes y mejorar'));
    await screen.findByRole('dialog');
    const planes = screen.getAllByRole('button', { name: /^Elegir .*al mes$/ });
    expect(planes.every((b) => b.disabled)).toBe(true);
    planes.forEach((b) => fireEvent.click(b));
    soltar();
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    expect(red).toEqual([PORTAL, PORTAL]);
  });

  it('elegir otro plan descarta el aviso y paga el plan nuevo', async () => {
    responder = SIRVE;
    await elegir(1);
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    expect(assign.mock.calls[0][0]).toMatch(/\/checkout\/w-planner\/proteam\?/);
    expect(screen.queryByRole('button', { name: 'Reintentar' })).toBeNull();
  });

  it('se puede cerrar sin pagar', async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Cerrar aviso de pago' }));
    expect(screen.queryByRole('button', { name: 'Reintentar' })).toBeNull();
    expect(red).toEqual([PORTAL]);
  });
});

it('app en respaldo y servidor con Wompi: se lee «Recarga la página para pagar» y no se abre nada', async () => {
  cleanup();
  vi.stubEnv(VAR, 'false');
  render(<PlansLauncher />);
  responder = () => r(409, { error: 'Recarga la página para pagar' });
  await elegir();
  await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringContaining('Recarga la página para pagar'), { type: 'error' }));
  expect(assign).not.toHaveBeenCalled();
  expect(red).toEqual(['/api/mp-subscribe']);
});

it('.env.example documenta la URL que la app arma y deja Wompi por defecto', () => {
  const ejemplo = readFileSync('.env.example', 'utf8');
  expect(ejemplo).toContain('${VITE_HUB_CHECKOUT_BASE}/checkout/w-planner/<pro|proteam|propower>');
  expect(ejemplo).not.toContain('/checkout?app=');
  expect(ejemplo).toMatch(/^VITE_WOMPI_CHECKOUT_ENABLED=true\r?$/m);
});
