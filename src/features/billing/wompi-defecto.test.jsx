// @vitest-environment jsdom
// Wompi por defecto, Mercado Pago de respaldo (QA del contrato pasarela-wompi.md, 25-dic-2026).
// Usa la pantalla de planes real: también se comprueba lo que lee la persona.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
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

const VAR = 'VITE_WOMPI_CHECKOUT_ENABLED';
const assign = vi.fn();
let errores, red;
const responde = (cuerpo, status = 200) => vi.stubGlobal('fetch', vi.fn(async (u) => {
  red.push(u);
  if (cuerpo instanceof Error) throw cuerpo;
  return { ok: status < 400, status, json: async () => cuerpo };
}));
const abrir = async () => {
  render(<PlansLauncher />);
  fireEvent.click(screen.getByTitle('Ver planes y mejorar'));
  return (await screen.findByRole('dialog')).textContent;
};
const elegir = () => fireEvent.click(screen.getAllByRole('button', { name: /^Elegir .*al mes$/ })[0]);

// PlansLauncher carga el modal con lazy(): con la máquina cargada, la primera importación pasaba del segundo que
// espera findByRole. Se precarga aquí, fuera del reloj de los casos.
beforeAll(() => import('./PlanSelectionModal.jsx'), 60_000);

beforeEach(() => {
  toast.mockClear(); assign.mockClear(); red = [];
  vi.stubGlobal('location', { origin: 'http://localhost', assign, search: '' });
  errores = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe.each([['ausente', undefined], ['vacía', ''], ['true', 'true'], ['FALSE', 'FALSE'], ['0', '0'], ['con espacio', 'false ']])(
  `${VAR} %s: Wompi`, (_n, valor) => {
    beforeEach(() => vi.stubEnv(VAR, valor));

    it('abre el checkout del Hub, no toca Mercado Pago ni lo promete', async () => {
      responde({ url: 'x', mp_viva: false, hub_viva: false });
      expect(await abrir()).not.toMatch(/Mercado ?Pago/i);
      elegir();
      await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
      expect(assign.mock.calls[0][0]).toMatch(/^https:\/\/panel\.softatumedida\.com\/checkout\/w-planner\/pro\?/);
      expect(red).toEqual(['/api/subscription-portal']);
    });

    it('con MP vivo no abre ningún pago', async () => {
      responde({ url: 'x', mp_viva: true, hub_viva: false });
      await abrir(); elegir();
      await waitFor(() => expect(toast).toHaveBeenCalled());
      expect(toast.mock.calls[0][0]).toMatch(/Mercado Pago.*cancélala/);
      expect(assign).not.toHaveBeenCalled();
      expect(red).toEqual(['/api/subscription-portal']);
    });
  });

describe(`${VAR} ausente y algo falla: mensaje, registro y nunca Mercado Pago`, () => {
  it.each([
    ['no se pudo comprobar MP', { mp_viva: null }, 200],
    ['respuesta 500', { error: 'x' }, 500],
    ['sin red', new TypeError('Failed to fetch'), 0],
  ])('%s', async (_n, cuerpo, status) => {
    vi.stubEnv(VAR, undefined);
    responde(cuerpo, status);
    await abrir(); elegir();
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect({ fijo: false, ...toast.mock.calls[0][1] }).toEqual({ type: 'error', fijo: false });
    expect(errores.mock.calls.flat().join(' ')).toContain('[PlansLauncher]');
    expect(assign).not.toHaveBeenCalled();
    expect(red).toEqual(['/api/subscription-portal']);
  });

  it.each(['', 'no-es-url', 'https://malo.test'])('VITE_HUB_CHECKOUT_BASE «%s»: va al panel oficial', async (base) => {
    vi.stubEnv(VAR, undefined);
    vi.stubEnv('VITE_HUB_CHECKOUT_BASE', base);
    responde({ mp_viva: false });
    await abrir(); elegir();
    await waitFor(() => expect(assign).toHaveBeenCalled());
    expect(assign.mock.calls[0][0]).toMatch(/^https:\/\/panel\.softatumedida\.com\//);
  });
});

it(`${VAR}=false: respaldo Mercado Pago, y la pantalla lo dice`, async () => {
  vi.stubEnv(VAR, 'false');
  responde({ init_point: 'http://mp.test/pagar' });
  expect(await abrir()).toMatch(/vía Mercado Pago/);
  elegir();
  await waitFor(() => expect(assign).toHaveBeenCalledWith('http://mp.test/pagar'));
  expect(red).toEqual(['/api/mp-subscribe']);
});

it('la variable se lee en un solo sitio', () => {
  const lecturas = ['src', 'api'].flatMap((d) => readdirSync(d, { recursive: true })
    .filter((f) => /\.jsx?$/.test(f) && !/\.test\./.test(f))
    .flatMap((f) => readFileSync(`${d}/${f}`, 'utf8').match(/env(\.|\[["'])VITE_WOMPI_CHECKOUT_ENABLED/g) ?? []));
  expect(lecturas).toHaveLength(1);
});
