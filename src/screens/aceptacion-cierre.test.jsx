// @vitest-environment jsdom
// Cierre de aceptación (tarea-aceptacion-3): nada de una cuenta llega a otra en el mismo navegador. Supabase es un doble; sin red.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';

const h = vi.hoisted(() => ({ usuario: null, oyentes: [], rpc: [], tablas: [], respuestas: {}, errorAlSalir: null, emitir: null, porTabla: {}, sinUsuario: false }));
vi.mock('../supabaseClient', () => {
  const cadena = (resultado) => {
    const q = new Proxy({}, {
      get: (_, p) => (p === 'then'
        ? (ok, ko) => Promise.resolve().then(resultado).then(ok, ko)
        : () => q),
    });
    return q;
  };
  const sesion = () => (h.usuario ? { user: h.usuario, access_token: 't' } : null);
  h.emitir = (evento) => h.oyentes.forEach((f) => f(evento, sesion()));
  const canal = { on: () => canal, subscribe: () => canal, track: async () => {}, send: async () => {}, unsubscribe: () => {}, presenceState: () => ({}) };
  return {
    supabase: {
      auth: {
        getSession: async () => ({ data: { session: sesion() }, error: null }),
        getUser: async () => ({ data: { user: h.sinUsuario ? null : h.usuario }, error: null }),
        onAuthStateChange: (f) => { h.oyentes.push(f); return { data: { subscription: { unsubscribe: () => {} } } }; },
        signOut: async () => {
          if (h.errorAlSalir) return { error: h.errorAlSalir };
          h.usuario = null; h.emitir('SIGNED_OUT'); return { error: null };
        },
      },
      rpc: (nombre, args) => {
        h.rpc.push([nombre, args]);
        return cadena(() => h.respuestas[nombre]?.(args) ?? { data: null, error: null });
      },
      from: (tabla) => { h.tablas.push(tabla); return cadena(() => h.porTabla[tabla]?.() ?? { data: null, error: null }); },
      channel: () => canal,
      removeChannel: () => {},
    },
  };
});

const { default: App } = await import('../ProductivityPlus.jsx');
const { ToastProvider } = await import('../ui/Toast.jsx');
const { ConfirmProvider } = await import('../ui/ConfirmDialog.jsx');
const { default: PremiumPanel } = await import('../features/config/PremiumPanel.jsx');
// El tablero es un import diferido de la app: en frío, la primera prueba no cabía en la espera de 1 s.
await import('../features/board/BoardTab');

const montar = () => render(<ToastProvider><ConfirmProvider><App /></ConfirmProvider></ToastProvider>);
const si = (extra = {}) => ({ data: { aceptada: true, version: '2026-07-18', ruta: '/anterior', ...extra }, error: null });
const no = (extra = {}) => si({ aceptada: false, ...extra });
const titulo = () => screen.queryByRole('heading', { name: 'Antes de seguir' });
const pausa = () => act(() => new Promise((r) => setTimeout(r, 30)));

beforeEach(() => {
  Object.assign(h, { usuario: { id: 'A', email: 'a@qa.test', user_metadata: {} }, oyentes: [], rpc: [], tablas: [], respuestas: {}, errorAlSalir: null, porTabla: {}, sinUsuario: false });
  h.respuestas.mi_aceptacion_legal = () => no();
  localStorage.clear();
  window.history.replaceState({}, '', '/app/');
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  for (const m of ['log', 'warn', 'error']) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const pedidas = (n) => h.rpc.filter(([x]) => x === n).length;
const fila = (id, title) => ({ id, title, status: 'Sin iniciar', start_date: '2026-12-01', end_date: '2026-12-31' });
const U = (id) => ({ id, email: `${id}@qa.test`, user_metadata: { full_name: id } });
const pend = () => { let soltar; const p = new Promise((r) => { soltar = r; }); return { p, soltar }; };
const txt = () => document.body.textContent;
const conTablero = () => {
  localStorage.setItem('pp_project_id', '5');
  h.usuario = U('A');
  h.respuestas.mi_aceptacion_legal = () => (h.usuario.id === 'A' ? si() : no());
  h.porTabla.projects = () => ({ data: { id: 5, name: 'TABLERO-A', owner_id: 'A' }, error: null });
  h.porTabla.tasks = () => ({ data: [fila(1, 'TAREA-A')], error: null });
  h.porTabla.participants = () => ({ data: [{ id: 1, name: 'Persona A', auth_user_id: 'A' }], error: null });
};
const cargas = () => h.tablas.filter((t) => t === 'tasks').length;

it.each(['TOKEN_REFRESHED', 'SIGNED_IN', 'USER_UPDATED'])('F-9 %s con B sin salida previa', async (ev) => {
  conTablero(); montar();
  await waitFor(() => expect(txt()).toContain('TAREA-A'), { timeout: 4000 }); // carga en frío
  h.usuario = U('B'); act(() => h.emitir(ev));
  await waitFor(() => expect(titulo()).not.toBeNull()); await pausa();
  expect(txt()).not.toContain('TAREA-A'); expect(txt()).not.toContain('TABLERO-A'); expect(txt()).not.toContain('Persona A');
});
it('mismo usuario: renovar no recarga ni pierde lo escrito', async () => {
  conTablero(); montar();
  await waitFor(() => expect(txt()).toContain('TAREA-A'));
  const caja = document.querySelector('input[type=text], input:not([type]), input[type=search], textarea');
  expect(caja).not.toBeNull();
  fireEvent.change(caja, { target: { value: 'borrador' } });
  const antes = [cargas(), h.rpc.length];
  for (const e of ['TOKEN_REFRESHED', 'SIGNED_IN', 'USER_UPDATED']) { h.usuario = U('A'); act(() => h.emitir(e)); }
  await pausa();
  expect([cargas(), h.rpc.length]).toEqual(antes);
  expect(caja.isConnected && caja.value).toBe('borrador');
});
it('salida en otra pestaña: vuelve a la entrada sin datos', async () => {
  conTablero(); montar();
  await waitFor(() => expect(txt()).toContain('TAREA-A'));
  h.usuario = null; act(() => h.emitir('SIGNED_OUT')); await pausa();
  expect(txt()).not.toContain('TAREA-A'); expect(txt()).not.toContain('Conectando base');
});
it('B con carga fallida no hereda nada de A', async () => {
  conTablero(); h.respuestas.mi_aceptacion_legal = () => si(); montar();
  await waitFor(() => expect(txt()).toContain('TAREA-A'));
  h.porTabla.tasks = () => ({ data: null, error: { message: 'x' } });
  h.usuario = U('B'); const c = cargas(); act(() => h.emitir('TOKEN_REFRESHED'));
  await waitFor(() => expect(cargas()).toBe(c + 1)); await pausa();
  expect(txt()).not.toContain('TAREA-A');
});
it.each([['datos', false], ['error', true]])('mismo usuario, dos tableros: la lenta (%s) no gana', async (_n, falla) => {
  h.respuestas.mi_aceptacion_legal = () => si(); h.usuario = U('A');
  h.porTabla.projects = () => ({ data: [{ id: 5, name: 'CINCO', owner_id: 'A' }, { id: 9, name: 'NUEVE', owner_id: 'A' }], error: null });
  const l = pend(); let n = 0;
  h.porTabla.tasks = () => (++n === 1 ? l.p.then((r) => { if (falla) throw new Error('tarde'); return r; }) : { data: [fila(2, 'DE-NUEVE')], error: null });
  h.porTabla.participants = () => ({ data: [{ id: 1, name: 'Persona A', auth_user_id: 'A' }], error: null });
  montar();
  const cinco = await screen.findByText('CINCO'); const nueve = screen.getByText('NUEVE');
  act(() => { cinco.click(); nueve.click(); });
  await waitFor(() => expect(txt()).toContain('DE-NUEVE'));
  await act(async () => { l.soltar({ data: [fila(1, 'DE-CINCO')], error: null }); }); await pausa();
  expect(txt()).toContain('DE-NUEVE'); expect(txt()).not.toContain('DE-CINCO');
});
it('unión por código de A que llega tarde no entra en la app de B', async () => {
  h.usuario = U('A'); h.respuestas.mi_aceptacion_legal = () => (h.usuario.id === 'A' ? si() : no());
  const l = pend(); h.respuestas.join_project_by_invite_code = () => l.p;
  montar();
  fireEvent.change(await screen.findByPlaceholderText(/c[oó]digo|ABC|ej/i), { target: { value: 'ABC123' } });
  const b = screen.getAllByRole('button').filter((x) => /unir/i.test(x.textContent)); fireEvent.click(b[b.length - 1]);
  await waitFor(() => expect(h.rpc.some(([x]) => x === 'join_project_by_invite_code')).toBe(true));
  h.usuario = U('B'); act(() => h.emitir('SIGNED_IN'));
  await waitFor(() => expect(titulo()).not.toBeNull());
  const c = cargas(); await act(async () => { l.soltar({ data: { id: 5, name: 'TABLERO-A', owner_id: 'X' }, error: null }); }); await pausa();
  expect(localStorage.getItem('pp_project_id')).toBeNull();
  expect(cargas()).toBe(c); expect(titulo()).not.toBeNull(); expect(txt()).not.toContain('TABLERO-A');
});
it('confirmar de A con B dentro: 0 POST', async () => {
  h.usuario = U('A');
  const f = vi.fn(async () => new Response(JSON.stringify({ mp_viva: true, hub_viva: false }))); vi.stubGlobal('fetch', f);
  montar();
  fireEvent.click(await screen.findByRole('button', { name: 'Ver o cancelar mi plan' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Cancelar mi plan' }));
  const ok = await screen.findByRole('button', { name: 'Sí, cancelar' });
  h.usuario = U('B'); act(() => h.emitir('SIGNED_IN')); await pausa();
  expect(screen.queryByRole('button', { name: 'Sí, cancelar' })).toBeNull();
  fireEvent.click(ok); await pausa();
  expect(f.mock.calls.filter(([, o]) => o?.method === 'POST').length).toBe(0);
});
it('crear de A con la sesión en camino y B dentro: 0 tableros creados', async () => {
  h.usuario = U('A'); h.respuestas.mi_aceptacion_legal = () => (h.usuario.id === 'A' ? si() : no());
  montar();
  const { supabase } = await import('../supabaseClient');
  await screen.findByRole('button', { name: 'Ver o cancelar mi plan' });
  fireEvent.click(screen.getAllByRole('button').find((x) => /crear/i.test(x.textContent)));
  const cajas = [...document.querySelectorAll('input')].filter((i) => i.offsetParent !== undefined);
  cajas.forEach((i) => fireEvent.change(i, { target: { value: 'clave1' } }));
  const l = pend(); const real = supabase.auth.getUser; const g = vi.fn(() => l.p); supabase.auth.getUser = g;
  try {
    screen.getAllByRole('button').filter((x) => /crear/i.test(x.textContent)).forEach((x) => fireEvent.click(x));
    await waitFor(() => expect(g).toHaveBeenCalled());
    h.usuario = U('B'); act(() => h.emitir('SIGNED_IN'));
    await waitFor(() => expect(titulo()).not.toBeNull());
    await act(async () => { l.soltar({ data: { user: U('B') }, error: null }); }); await pausa();
  } finally { supabase.auth.getUser = real; }
  expect(pedidas('create_project_secure')).toBe(0);
});
describe('F-7', () => {
  const free = { tier: 'free', status: 'active', display_name: 'Gratis', ia_current: 0, ia_max: 0, total_current: 0, total_max: 1 };
  const pro = { ...free, tier: 'pro_solo', display_name: 'Pro' };
  const panel = async (cap, fila, vivas) => {
    h.respuestas.user_ia_capacity = () => (cap ? { data: cap, error: null } : { data: null, error: { message: 'x' } });
    h.porTabla.users_premium = () => fila;
    vi.stubGlobal('fetch', vi.fn(async () => { if (!vivas) throw new TypeError('x'); return new Response(JSON.stringify(vivas)); }));
    render(<ConfirmProvider><PremiumPanel /></ConfirmProvider>);
    await waitFor(() => expect(txt()).not.toContain('Cargando'));
    return { mp: !!screen.queryByRole('button', { name: /^Cancelar/ }), hub: !!screen.queryByRole('button', { name: /Gestionar o/ }), aqui: /cancelarla desde aquí/.test(txt()) };
  };
  const ilegible = { data: null, error: { message: 'x' } };
  const base = { status: 'active', current_period_end: '2099-01-01T00:00:00Z', metadata: {} };
  const filaMp = { data: { ...base, tier: 'pro_solo', mp_preapproval_id: 'pre', metadata: { mp_status: 'authorized' } }, error: null };
  const filaHub = { data: { ...base, tier: 'pro_solo', metadata: { provider: 'wompi-hub' } }, error: null };
  const sinFila = { data: null, error: null };

  it.each([
    ['gratis, portal caído', free, null, true, true, true],
    ['pago, portal caído', pro, null, true, true, true],
    ['pago, MP viva', pro, { mp_viva: true, hub_viva: false }, true, false, false],
    ['pago, Hub viva', pro, { mp_viva: false, hub_viva: true }, false, true, false],
    ['pago, ninguna', pro, { mp_viva: false, hub_viva: false }, false, false, false],
    ['pago, hub sin saber', pro, { mp_viva: true, hub_viva: null }, true, true, true],
    ['sin capacidad, ninguna', null, { mp_viva: false, hub_viva: false }, false, false, false],
    ['sin capacidad, caído', null, null, true, true, true],
  ])('fila ilegible: %s', async (_n, cap, vivas, mp, hub, aqui) => {
    expect(await panel(cap, ilegible, vivas)).toEqual({ mp, hub, aqui });
  });

  it.each([['de Mercado Pago', filaMp, 'mp'], ['del Hub', filaHub, 'hub']])('fila %s y portal caído: sale su botón, con o sin plan legible', async (_n, fila, via) => {
    expect((await panel(pro, fila, null))[via]).toBe(true);
    cleanup();
    expect((await panel(null, fila, null))[via]).toBe(true);
  });

  const capacidades = [['pago', pro], ['gratis', free], ['ilegible', null]];
  const filas = [['MP', filaMp], ['Hub', filaHub], ['sin fila', sinFila], ['ilegible', ilegible]];
  const portales = [['caído', null], ['vacío', {}], ['ninguna', { mp_viva: false, hub_viva: false }], ['MP', { mp_viva: true, hub_viva: false }], ['Hub', { mp_viva: false, hub_viva: true }]];
  const todos = capacidades.flatMap(([c, cap]) => filas.flatMap(([f, fila]) => portales.map(([p, vivas]) => [`${c}/${f}/${p}`, cap, fila, vivas])));
  it.each(todos)('nunca promete un botón ausente ni deja sin camino: %s', async (_n, cap, fila, vivas) => {
    const r = await panel(cap, fila, vivas);
    if (r.aqui) expect(r.mp || r.hub).toBe(true);
    if (vivas?.mp_viva === true) expect(r.mp).toBe(true);
    if (vivas?.hub_viva === true) expect(r.hub).toBe(true);
    if (vivas?.mp_viva == null && (!cap || fila === ilegible)) expect([r.mp, r.hub]).toEqual([true, true]);
    if (vivas?.mp_viva === false && vivas.hub_viva === false && !cap) expect([r.mp, r.hub, r.aqui]).toEqual([false, false, false]);
  });
});
it('PlansLauncher: el plan de A no se muestra a B y no se abre su pago', async () => {
  const { default: PL } = await import('../features/billing/PlansLauncher.jsx');
  let tier = 'pro_power'; h.respuestas.user_ia_capacity = () => ({ data: { tier }, error: null });
  const l = pend(); vi.stubGlobal('fetch', vi.fn(() => l.p));
  const assign = vi.fn(); const w = window.location; vi.stubGlobal('location', { ...w, origin: 'http://x', assign, search: '', pathname: '/' });
  const Prov = ({ c }) => <ToastProvider><PL key={c} cuenta={c} /></ToastProvider>;
  const r = render(<Prov c="A" />); await pausa(); const n = pedidas('user_ia_capacity');
  tier = 'free'; r.rerender(<Prov c="B" />); await pausa();
  expect(pedidas('user_ia_capacity')).toBe(n + 1);
  fireEvent.click(screen.getByRole('button', { name: /Planes/ }));
  await waitFor(() => expect(screen.queryAllByRole('button').length).toBeGreaterThan(2));
  const b = screen.getAllByRole('button').filter((x) => /suscrib|elegir|mejorar|pro solo|activar/i.test(x.textContent) && !x.disabled)[0];
  expect(b).toBeTruthy(); fireEvent.click(b); await pausa();
  h.usuario = U('C'); await act(async () => { l.soltar(new Response(JSON.stringify({ mp_viva: false, init_point: 'x' }))); }); await pausa();
  expect(fetch).toHaveBeenCalled(); expect(assign).not.toHaveBeenCalled();
});

it('el aviso de compra con Mercado Pago vivo nombra un botón que existe en la pantalla de proyectos', async () => {
  h.usuario = U('A'); h.respuestas.mi_aceptacion_legal = () => si();
  h.respuestas.user_ia_capacity = () => ({ data: { tier: 'free', status: 'active' }, error: null });
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ mp_viva: true }))));
  montar();
  fireEvent.click(await screen.findByRole('button', { name: 'Ver o cancelar mi plan' }));
  fireEvent.click(screen.getAllByRole('button').find((x) => /Planes/.test(x.textContent)));
  fireEvent.click((await screen.findAllByRole('button', { name: /^Elegir / }))[0]);
  await waitFor(() => expect(txt()).toContain('toca «Ver o cancelar mi plan»'));
  expect(screen.getByRole('button', { name: 'Ver o cancelar mi plan' })).toBeTruthy();
});
it('crear desde plantilla de A con la sesión en camino y B dentro: 0 tableros creados', async () => {
  h.usuario = U('A'); h.respuestas.mi_aceptacion_legal = () => (h.usuario.id === 'A' ? si() : no());
  h.porTabla.project_templates = () => ({ data: [{ id: 1, name: 'PLANTILLA', tasks_schema: [], config: {} }], error: null });
  montar();
  const { supabase } = await import('../supabaseClient');
  fireEvent.click(await screen.findByRole('button', { name: 'Plantillas' }));
  fireEvent.click(await screen.findByText('PLANTILLA'));
  fireEvent.change(screen.getAllByPlaceholderText('Mínimo 4 caracteres...').at(-1), { target: { value: 'clave1' } });
  const l = pend(); const real = supabase.auth.getUser; const g = vi.fn(() => l.p); supabase.auth.getUser = g;
  try {
    fireEvent.click(screen.getByRole('button', { name: /Crear proyecto desde/ }));
    await waitFor(() => expect(g).toHaveBeenCalled());
    h.usuario = U('B'); act(() => h.emitir('SIGNED_IN'));
    await waitFor(() => expect(titulo()).not.toBeNull());
    await act(async () => { l.soltar({ data: { user: U('B') }, error: null }); }); await pausa();
  } finally { supabase.auth.getUser = real; }
  expect(pedidas('create_project_secure')).toBe(0);
});
it.each(['SIGNED_IN', 'TOKEN_REFRESHED'])('%s antes de que resuelva la lectura inicial: la app acaba siendo de la sesión vigente', async (ev) => {
  h.usuario = U('B'); h.respuestas.mi_aceptacion_legal = () => no();
  montar();
  act(() => h.emitir(ev));
  await waitFor(() => expect(titulo()).not.toBeNull()); await pausa();
  expect(pedidas('mi_aceptacion_legal')).toBe(1);
});

it('nombre que A estaba guardando y B entra antes de la respuesta: no se escribe con la sesión de B', async () => {
  h.usuario = { id: 'A', email: 'a@qa.test', user_metadata: {} };
  h.respuestas.mi_aceptacion_legal = () => (h.usuario.id === 'A' ? si() : no());
  montar();
  const { supabase } = await import('../supabaseClient');
  const l = pend(); const g = vi.fn(() => l.p); supabase.auth.updateUser = g;
  try {
    const caja = (await screen.findByText(/cómo te llamas/i)).closest('[role=dialog]');
    fireEvent.change(caja.querySelector('input'), { target: { value: 'Ana Lopez' } });
    fireEvent.click([...caja.querySelectorAll('button')].at(-1));
    await waitFor(() => expect(g).toHaveBeenCalled());
    h.usuario = U('B'); act(() => h.emitir('SIGNED_IN'));
    await waitFor(() => expect(titulo()).not.toBeNull());
    await act(async () => { l.soltar({ data: {}, error: null }); }); await pausa();
  } finally { delete supabase.auth.updateUser; }
  expect(pedidas('sync_my_name_across_projects')).toBe(0);
});
it.each([['normal', false], ['desde plantilla', true]])('crear (%s): B entra con el RPC en camino y no se escribe nada más con su sesión', async (_n, plantilla) => {
  h.usuario = U('A'); h.respuestas.mi_aceptacion_legal = () => (h.usuario.id === 'A' ? si() : no());
  h.porTabla.project_templates = () => ({ data: [{ id: 1, name: 'PLANTILLA', tasks_schema: [{ title: 'ej' }], indicators_schema: ['i'], config: {} }], error: null });
  const l = pend(); h.respuestas.create_project_secure = () => l.p;
  montar();
  if (plantilla) {
    fireEvent.click(await screen.findByRole('button', { name: 'Plantillas' }));
    fireEvent.click(await screen.findByText('PLANTILLA'));
  } else {
    fireEvent.click(await screen.findByRole('button', { name: 'Crear' }));
    fireEvent.change(screen.getByPlaceholderText('Ej: Equipo Comercial Q2'), { target: { value: 'Nuevo' } });
  }
  fireEvent.change(screen.getAllByPlaceholderText('Mínimo 4 caracteres...').at(-1), { target: { value: 'clave1' } });
  fireEvent.click(screen.getByRole('button', { name: plantilla ? /Crear proyecto desde/ : /^Crear proyecto →/ }));
  await waitFor(() => expect(pedidas('create_project_secure')).toBe(1));
  h.usuario = U('B'); act(() => h.emitir('SIGNED_IN'));
  await waitFor(() => expect(titulo()).not.toBeNull());
  const antes = h.tablas.length;
  await act(async () => { l.soltar({ data: { id: 7, name: 'Nuevo', owner_id: 'A' }, error: null }); }); await pausa();
  expect(h.tablas.slice(antes)).toEqual([]);
  expect(localStorage.getItem('pp_project_id')).toBeNull();
});
