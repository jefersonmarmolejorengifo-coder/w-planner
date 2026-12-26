// @vitest-environment jsdom
// WP-04: pantalla de aceptación dentro de la app real (ProductivityPlus). Supabase es un doble; sin red.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { readFileSync } from 'node:fs';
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

const montar = () => render(<ToastProvider><ConfirmProvider><App /></ConfirmProvider></ToastProvider>);
const si = (extra = {}) => ({ data: { aceptada: true, version: '2026-07-18', ruta: '/anterior', ...extra }, error: null });
const no = (extra = {}) => si({ aceptada: false, ...extra });
const titulo = () => screen.queryByRole('heading', { name: 'Antes de seguir' });
const casillas = () => screen.getAllByRole('checkbox');
const aceptaciones = () => h.rpc.filter(([n]) => n === 'aceptar_textos_legales');
const enviar = () => screen.getByRole('button', { name: 'Aceptar y entrar' });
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

describe('sin aceptar no se usa la app', () => {
  it('cuenta anterior con tablero guardado e invitación: dos casillas sin marcar y 0 lecturas o escrituras', async () => {
    localStorage.setItem('pp_project_id', '5');
    window.history.replaceState({}, '', '/app/?join=ABC123');
    montar();
    await waitFor(() => expect(titulo()).not.toBeNull());
    await pausa();
    expect(casillas().map((c) => c.checked)).toEqual([false, false]);
    expect(h.tablas).toEqual([]);
    expect(h.rpc.map(([n]) => n)).toEqual(['mi_aceptacion_legal']);
    // La invitación sigue en la URL: recargar a mitad no la pierde.
    expect(window.location.search).toBe('?join=ABC123');
    const enlaces = screen.getAllByRole('link').map((a) => a.getAttribute('href'));
    expect(enlaces).toEqual(expect.arrayContaining(['/anterior/terminos', '/anterior/tratamiento-datos', '/anterior/privacidad']));
    expect(screen.getByRole('button', { name: 'Cerrar sesión' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Ver o cancelar mi plan' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'info@softatumedida.com' }).getAttribute('href')).toMatch(/^mailto:.*Borrar/);
    // Escape no cierra la pantalla.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(titulo()).not.toBeNull();
  });

  it('con una o ninguna casilla no se guarda nada', async () => {
    montar();
    await waitFor(() => expect(titulo()).not.toBeNull());
    fireEvent.click(enviar());
    fireEvent.click(casillas()[0]);
    fireEvent.click(enviar());
    fireEvent.click(casillas()[0]);
    fireEvent.click(casillas()[1]);
    fireEvent.click(enviar());
    await pausa();
    expect(aceptaciones()).toEqual([]);
    expect(titulo()).not.toBeNull();
  });

  it('acepta una sola vez (doble clic), manda la versión mostrada y la invitación continúa', async () => {
    window.history.replaceState({}, '', '/app/?join=ABC123');
    let aceptado = false;
    h.respuestas.mi_aceptacion_legal = () => (aceptado ? si() : no());
    h.respuestas.aceptar_textos_legales = () => { aceptado = true; return si(); };
    montar();
    await waitFor(() => expect(titulo()).not.toBeNull());
    casillas().forEach((c) => fireEvent.click(c));
    fireEvent.click(enviar());
    fireEvent.submit(document.querySelector('form'));
    await waitFor(() => expect(titulo()).toBeNull());
    await pausa();
    expect(aceptaciones()).toEqual([['aceptar_textos_legales', { p_version_vista: '2026-07-18' }]]);
    expect(window.location.search).toBe('');
    expect(h.rpc.map(([n]) => n)).toContain('join_project_by_invite_code');
  });

  it('si la versión cambió con la pantalla abierta: desmarca, avisa y enlaza los textos nuevos', async () => {
    let vigente = no();
    h.respuestas.mi_aceptacion_legal = () => vigente;
    h.respuestas.aceptar_textos_legales = () => { vigente = no({ version: '2027-01-10', ruta: '' }); return vigente; };
    montar();
    await waitFor(() => expect(titulo()).not.toBeNull());
    casillas().forEach((c) => fireEvent.click(c));
    fireEvent.click(enviar());
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/textos cambiaron/));
    expect(casillas().map((c) => c.checked)).toEqual([false, false]);
    expect(screen.getByRole('link', { name: 'Términos y condiciones' }).getAttribute('href')).toBe('/terminos');
    expect(h.tablas).toEqual([]);
  });

  it('error al guardar: avisa, sigue en la pantalla y deja reintentar', async () => {
    h.respuestas.aceptar_textos_legales = () => ({ data: null, error: { code: 'XX000', message: 'boom' } });
    montar();
    await waitFor(() => expect(titulo()).not.toBeNull());
    casillas().forEach((c) => fireEvent.click(c));
    fireEvent.click(enviar());
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/No pudimos guardar/));
    expect(enviar().disabled).toBe(false);
    expect(h.tablas).toEqual([]);
  });

  it.each([
    ['error de la base', () => ({ data: null, error: { code: 'XX000', message: 'boom' } })],
    ['excepción de red', () => { throw new TypeError('fetch failed'); }],
    ['respuesta vacía', () => ({ data: null, error: null })],
    ['42883, falta una función interna', () => ({ data: null, error: { code: '42883', message: 'no existe' } })],
  ])('error de lectura (%s): no abre, ofrece reintentar, cerrar sesión y el plan', async (_n, fallo) => {
    h.respuestas.mi_aceptacion_legal = fallo;
    montar();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Reintentar' })).not.toBeNull());
    expect(h.tablas).toEqual([]);
    expect(screen.queryAllByRole('checkbox')).toEqual([]);
    expect(screen.getByRole('button', { name: 'Cerrar sesión' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Ver o cancelar mi plan' })).toBeTruthy();
    h.respuestas.mi_aceptacion_legal = () => si();
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
    await waitFor(() => expect(titulo()).toBeNull());
  });

  it('cerrar sesión: si falla se dice; si funciona, la pantalla se va y otra cuenta vuelve a consultarse', async () => {
    h.errorAlSalir = new Error('sin red');
    montar();
    await waitFor(() => expect(titulo()).not.toBeNull());
    fireEvent.click(casillas()[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Cerrar sesión' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/No pudimos cerrar/));
    h.errorAlSalir = null;
    fireEvent.click(screen.getByRole('button', { name: 'Cerrar sesión' }));
    await waitFor(() => expect(titulo()).toBeNull());
    h.usuario = { id: 'B', email: 'b@qa.test', user_metadata: {} };
    act(() => h.emitir('SIGNED_IN'));
    await waitFor(() => expect(titulo()).not.toBeNull());
    expect(casillas().map((c) => c.checked)).toEqual([false, false]);
    expect(h.tablas).toEqual([]);
  });

  it('ver o cancelar el plan funciona sin tablero', async () => {
    h.respuestas.user_ia_capacity = () => ({ data: { tier: 'pro_solo', status: 'active', display_name: 'Pro Solo', ia_current: 0, ia_max: 2, total_current: 0, total_max: 5 }, error: null });
    montar();
    await waitFor(() => expect(titulo()).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Ver o cancelar mi plan' }));
    expect(await screen.findByText('Plan Pro Solo')).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Gestionar o cancelar mi plan' })).toBeTruthy();
    expect(h.tablas).not.toContain('projects');
  });
});

describe('contrato: casos que hoy fallan', () => {
  it('la respuesta tardía de la cuenta A no abre la app a la cuenta B, que no ha aceptado', async () => {
    let soltar;
    let consultas = 0;
    h.respuestas.mi_aceptacion_legal = () => (++consultas === 1 ? new Promise((r) => { soltar = r; }) : no());
    montar();
    await waitFor(() => expect(soltar).toBeTruthy());
    act(() => h.emitir('SIGNED_OUT'));
    h.usuario = { id: 'B', email: 'b@qa.test', user_metadata: {} };
    act(() => h.emitir('SIGNED_IN'));
    await waitFor(() => expect(titulo()).not.toBeNull());
    await act(async () => { soltar(si()); });
    await pausa();
    expect(titulo()).not.toBeNull();
  });

  it('sin poder leer user_ia_capacity, igual se puede cancelar (el portal sí responde)', async () => {
    h.respuestas.user_ia_capacity = () => ({ data: null, error: { code: 'XX000', message: 'boom' } });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ mp_viva: true, hub_viva: false }), { status: 200 })));
    montar();
    await waitFor(() => expect(titulo()).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Ver o cancelar mi plan' }));
    await waitFor(() => expect(h.rpc.map(([n]) => n)).toContain('user_ia_capacity'));
    await pausa();
    expect(screen.queryByRole('button', { name: 'Cancelar mi plan' })).not.toBeNull();
  });
});

describe('no molesta a quien no debe', () => {
  it('quien ya aceptó entra sin ver la pantalla (recargar no vuelve a pedir)', async () => {
    h.respuestas.mi_aceptacion_legal = () => si();
    montar();
    await waitFor(() => expect(h.rpc.length).toBeGreaterThan(0));
    await pausa();
    expect(titulo()).toBeNull();
    expect(aceptaciones()).toEqual([]);
  });

  it.each(['PGRST202'])('código nuevo sin la migración (%s): no bloquea y lo registra', async (code) => {
    h.respuestas.mi_aceptacion_legal = () => ({ data: null, error: { code, message: 'no existe' } });
    montar();
    await waitFor(() => expect(h.rpc.length).toBeGreaterThan(0));
    await pausa();
    expect(titulo()).toBeNull();
    expect(console.error.mock.calls.flat().join()).toMatch(/falta la migración 20261226120000/);
  });

  it('sin sesión no se consulta nada', async () => {
    h.usuario = null;
    montar();
    await pausa();
    expect(h.rpc).toEqual([]);
    expect(titulo()).toBeNull();
  });
});

it('las fechas de la migración son las de los textos publicados', () => {
  const sql = readFileSync('supabase/migrations/20261226120000_aceptacion_legal.sql', 'utf8');
  const legal = readFileSync('web/src/data/legal.js', 'utf8');
  const meses = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  const iso = (nombre) => {
    const [, d, m, a] = legal.match(new RegExp(`${nombre} = '(\\d+) de (\\w+) de (\\d+)'`));
    return `${a}-${String(meses.indexOf(m) + 1).padStart(2, '0')}-${d.padStart(2, '0')}`;
  };
  const filas = [...sql.matchAll(/\('(\d{4}-\d\d-\d\d)', timestamptz '(\d{4}-\d\d-\d\d) 00:00:00-05', '([^']*)'\)/g)].map((f) => f.slice(1));
  expect(filas).toEqual([
    [iso('VIGENCIA_ANTERIOR'), iso('VIGENCIA_ANTERIOR'), '/anterior'],
    [iso('VIGENCIA'), iso('VIGENCIA'), ''],
  ]);
});

// ── Segunda vuelta ──────────────────────────────────────────────────────────
const pendiente = () => { let soltar; const promesa = new Promise((r) => { soltar = r; }); return { promesa, soltar }; };
const cambiarDeCuenta = async (id = 'B') => {
  act(() => h.emitir('SIGNED_OUT'));
  h.usuario = { id, email: `${id.toLowerCase()}@qa.test`, user_metadata: {} };
  act(() => h.emitir('SIGNED_IN'));
};
const pedidas = (nombre) => h.rpc.filter(([n]) => n === nombre).length;
// Primera llamada: queda pendiente. Las siguientes: `despues`.
const primeraPendiente = (despues) => {
  const p = pendiente();
  let n = 0;
  return { ...p, responder: () => (++n === 1 ? p.promesa : despues()) };
};

describe('lo que queda en camino de la cuenta A no abre la app a B', () => {
  const bEnSuPantalla = async () => {
    await waitFor(() => expect(titulo()).not.toBeNull());
    await pausa();
  };
  const sigueB = async () => {
    await pausa();
    expect(titulo()).not.toBeNull();
    expect(casillas().map((c) => c.checked)).toEqual([false, false]);
  };

  it('«Aceptar» de A que responde tarde', async () => {
    const p = pendiente();
    h.respuestas.aceptar_textos_legales = () => p.promesa;
    montar();
    await waitFor(() => expect(titulo()).not.toBeNull());
    casillas().forEach((c) => fireEvent.click(c));
    fireEvent.click(enviar());
    await waitFor(() => expect(pedidas('aceptar_textos_legales')).toBe(1));
    await cambiarDeCuenta();
    await bEnSuPantalla();
    h.respuestas.mi_aceptacion_legal = () => si(); // lo que respondería por A
    await act(async () => { p.soltar(si()); });
    await sigueB();
    expect(h.tablas).toEqual([]);
  });

  it('«Reintentar» de A que responde tarde', async () => {
    const p = pendiente();
    const fallo = { data: null, error: { code: 'XX000', message: 'boom' } };
    h.respuestas.mi_aceptacion_legal = () => fallo;
    montar();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Reintentar' })).not.toBeNull());
    h.respuestas.mi_aceptacion_legal = () => p.promesa;
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
    await waitFor(() => expect(pedidas('mi_aceptacion_legal')).toBe(2));
    h.respuestas.mi_aceptacion_legal = () => no();
    await cambiarDeCuenta();
    await bEnSuPantalla();
    await act(async () => { p.soltar(si()); });
    await sigueB();
  });

  it.each([
    ['la invitación ?join', () => {
      window.history.replaceState({}, '', '/app/?join=ABC123');
      const p = pendiente();
      h.respuestas.join_project_by_invite_code = () => p.promesa;
      return [p, () => h.rpc.some(([n]) => n === 'join_project_by_invite_code'), { data: [{ id: 9, name: 'de A' }], error: null }];
    }],
    ['el tablero guardado', () => {
      localStorage.setItem('pp_project_id', '5');
      const p = pendiente();
      h.porTabla.projects = () => p.promesa;
      return [p, () => h.tablas.includes('projects'), { data: { id: 5, name: 'de A', owner_id: 'A' }, error: null }];
    }],
    ['la carga del tablero', () => {
      localStorage.setItem('pp_project_id', '5');
      const p = pendiente();
      h.porTabla.projects = () => ({ data: { id: 5, name: 'de A', owner_id: 'X' }, error: null });
      h.porTabla.tasks = () => p.promesa;
      return [p, () => h.tablas.includes('tasks'), { data: [], error: null }];
    }],
  ])('%s de A, resuelta con B dentro y sin aceptar', async (_n, preparar) => {
    let consultas = 0;
    h.respuestas.mi_aceptacion_legal = () => (++consultas === 1 ? si() : no());
    const [p, enCamino, respuesta] = preparar();
    montar();
    await waitFor(() => expect(enCamino()).toBe(true));
    await cambiarDeCuenta();
    await bEnSuPantalla();
    await act(async () => { p.soltar(respuesta); });
    await sigueB();
  });

  it('salir y volver a entrar con la misma cuenta: manda la consulta nueva', async () => {
    const p = primeraPendiente(() => no());
    h.respuestas.mi_aceptacion_legal = p.responder;
    montar();
    await waitFor(() => expect(pedidas('mi_aceptacion_legal')).toBe(1));
    await cambiarDeCuenta('A');
    await bEnSuPantalla();
    await act(async () => { p.soltar(si()); });
    await sigueB();
  });
});

describe('textos sin consultar', () => {
  it('no enlaza ningún texto; al reintentar aparecen los que rigen', async () => {
    h.respuestas.mi_aceptacion_legal = () => ({ data: null, error: { code: 'XX000', message: 'boom' } });
    montar();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Reintentar' })).not.toBeNull());
    expect(screen.getAllByRole('link').map((a) => a.getAttribute('href').split(':')[0])).toEqual(['mailto']);
    h.respuestas.mi_aceptacion_legal = () => no();
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
    await waitFor(() => expect(screen.queryByRole('link', { name: 'Términos y condiciones' })).not.toBeNull());
    expect(screen.getByRole('link', { name: 'Términos y condiciones' }).getAttribute('href')).toBe('/anterior/terminos');
  });
});

describe('plan ilegible (user_ia_capacity caída)', () => {
  const panel = () => render(<ConfirmProvider><PremiumPanel /></ConfirmProvider>);
  const caida = () => ({ data: null, error: { code: 'XX000', message: 'boom' } });
  const portal = (get, post) => {
    const f = vi.fn(async (_u, o) => (o?.method === 'POST' ? post() : get()));
    vi.stubGlobal('fetch', f);
    return f;
  };
  const json = (o, status = 200) => () => new Response(JSON.stringify(o), { status });
  const cancelar = () => screen.queryByRole('button', { name: 'Cancelar mi plan' });
  const gestionar = () => screen.queryByRole('button', { name: /Gestionar o cancelar mi plan/ });
  const listo = () => waitFor(() => expect(screen.queryByRole('button', { name: 'Reintentar' })).not.toBeNull());
  beforeEach(() => { h.respuestas.user_ia_capacity = caida; });

  it.each([
    ['servidor de suscripciones caído', () => { throw new TypeError('fetch failed'); }, true, true],
    ['servidor con error 500', json({ error: 'x' }, 500), true, true],
    ['solo Mercado Pago viva', json({ mp_viva: true, hub_viva: false }), true, false],
    ['solo Hub viva', json({ mp_viva: false, hub_viva: true }), false, true],
    ['ninguna viva', json({ mp_viva: false, hub_viva: false }), false, false],
  ])('%s: mensaje llano, Reintentar y los botones que tocan', async (_n, get, mp, hub) => {
    portal(get);
    panel();
    await listo();
    expect(screen.getByRole('alert').textContent).toMatch(/No pudimos consultar tu plan/);
    expect(document.body.textContent).not.toMatch(/migración|Plan Gratis|free/i);
    expect(!!cancelar()).toBe(mp);
    expect(!!gestionar()).toBe(hub);
  });

  it('sin poder leer la sesión: salen los dos botones, no se queda cargando', async () => {
    h.sinUsuario = true;
    panel();
    await listo();
    expect(cancelar()).not.toBeNull();
    expect(gestionar()).not.toBeNull();
  });

  it('cancelar confirma, llama al portal y lo dice aunque el plan siga ilegible', async () => {
    let viva = true;
    const f = portal(() => new Response(JSON.stringify({ mp_viva: viva, hub_viva: false })),
      () => { viva = false; return new Response(JSON.stringify({ cancelado: true })); });
    panel();
    await listo();
    fireEvent.click(cancelar());
    fireEvent.click(await screen.findByRole('button', { name: 'Sí, cancelar' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/cancelamos tu suscripción/));
    expect(f.mock.calls.filter(([, o]) => o?.method === 'POST').map(([u]) => u)).toEqual(['/api/subscription-portal']);
    expect(cancelar()).toBeNull();
  });

  it('Reintentar recupera el plan', async () => {
    portal(json({ mp_viva: false, hub_viva: true }));
    panel();
    await listo();
    h.respuestas.user_ia_capacity = () => ({ data: { tier: 'pro_solo', status: 'active', display_name: 'Pro Solo', ia_current: 0, ia_max: 2, total_current: 0, total_max: 5 }, error: null });
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
    expect(await screen.findByText('Plan Pro Solo')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Reintentar' })).toBeNull();
  });
});

describe('sin tablero propio', () => {
  it.each([
    ['con el plan legible', () => ({ data: { tier: 'pro_solo', status: 'active', display_name: 'Pro Solo', ia_current: 0, ia_max: 2, total_current: 0, total_max: 5 }, error: null })],
    ['con el plan ilegible', () => ({ data: null, error: { code: 'XX000', message: 'boom' } })],
  ])('en la pantalla de proyectos se cancela %s', async (_n, capacidad) => {
    h.respuestas.mi_aceptacion_legal = () => si();
    h.respuestas.user_ia_capacity = capacidad;
    h.porTabla.projects = () => ({ data: [], error: null });
    h.porTabla.project_members = () => ({ data: [], error: null });
    const f = vi.fn(async (_u, o) => new Response(JSON.stringify(o?.method === 'POST' ? { cancelado: true } : { mp_viva: true, hub_viva: false })));
    vi.stubGlobal('fetch', f);
    montar();
    fireEvent.click(await screen.findByRole('button', { name: 'Ver o cancelar mi plan' }));
    fireEvent.click(await screen.findByRole('button', { name: /^Cancelar (mi plan|la de Mercado Pago)$/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Sí, cancelar' }));
    await waitFor(() => expect(f.mock.calls.some(([, o]) => o?.method === 'POST')).toBe(true));
  });
});

// Camino real: la carga del tablero de A queda colgada, A sale, B entra, elige su tablero en la
// pantalla de proyectos y entonces responde la de A.
it('la carga de tareas de A que llega tarde no cambia el tablero ni el usuario de B', async () => {
  const fila = (title) => ({ id: 1, title, status: 'Sin iniciar', start_date: '2026-12-01', end_date: '2026-12-31' });
  let soltar;
  const lenta = new Promise((r) => { soltar = r; });
  h.respuestas.mi_aceptacion_legal = () => si();
  localStorage.setItem('pp_project_id', '5');
  let proyectosDeB = 0;
  h.porTabla.projects = () => {
    if (h.usuario.id === 'A') return { data: { id: 5, name: 'TABLERO-A', owner_id: 'A' }, error: null };
    // La primera es la del id guardado de A, que a B no le deja leer la base.
    return { data: ++proyectosDeB === 1 ? null : [{ id: 9, name: 'TABLERO-B', owner_id: 'B' }], error: null };
  };
  let cargas = 0;
  h.porTabla.tasks = () => (++cargas === 1 ? lenta : { data: [fila('TAREA-DE-B')], error: null });
  h.porTabla.participants = () => ({ data: [{ id: h.usuario.id === 'A' ? 1 : 2, name: `Persona ${h.usuario.id}`, auth_user_id: h.usuario.id }], error: null });
  montar();
  await waitFor(() => expect(cargas).toBe(1));
  act(() => h.emitir('SIGNED_OUT'));
  h.usuario = { id: 'B', email: 'b@qa.test', user_metadata: {} };
  act(() => h.emitir('SIGNED_IN'));
  fireEvent.click(await screen.findByText('TABLERO-B'));
  await waitFor(() => expect(document.body.textContent).toContain('TAREA-DE-B'));
  // La cabecera: el nombre del usuario activo está junto a «Cambiar».
  const activo = () => screen.getByRole('button', { name: 'Cambiar' }).parentElement.textContent;
  await waitFor(() => expect(activo()).toContain('Persona B'));
  await act(async () => { soltar({ data: [fila('TAREA-SECRETA-A')], error: null }); });
  await pausa();
  expect({
    tareaDeA: document.body.textContent.includes('TAREA-SECRETA-A'),
    tareaDeB: document.body.textContent.includes('TAREA-DE-B'),
    usuarioActivoA: activo().includes('Persona A'),
  }).toEqual({ tareaDeA: false, tareaDeB: true, usuarioActivoA: false });
});

describe('M3: regreso del pago (?billing=return)', () => {
  const capa = () => screen.queryByText(/Confirmando tu pago|Suscripción activada|Tu pago se está procesando/);
  const volver = () => {
    window.history.replaceState({}, '', '/app/?billing=return&via=wompi');
    h.usuario = { id: 'A', email: 'a@qa.test', user_metadata: { full_name: 'Ana Prueba' } };
    h.respuestas.user_ia_capacity = () => ({ data: { tier: 'pro_solo', status: 'active', display_name: 'Pro' }, error: null });
    montar();
  };

  it('sin aceptación vigente se ve la aceptación; tras aceptar sale el resultado y «Continuar» no queda atrapado', async () => {
    h.respuestas.aceptar_textos_legales = () => si();
    volver();
    await waitFor(() => expect(titulo()).not.toBeNull());
    await pausa();
    expect(capa()).toBeNull();
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);
    casillas().forEach((c) => fireEvent.click(c));
    h.respuestas.mi_aceptacion_legal = () => si();
    fireEvent.click(enviar());
    const continuar = await screen.findByRole('button', { name: 'Continuar' });
    expect(titulo()).toBeNull();
    expect(screen.queryByText('¡Suscripción activada!')).not.toBeNull();
    await pausa(); // React retira la escucha del diálogo anterior justo después de pintar.
    continuar.focus();
    expect(document.activeElement).toBe(continuar);
    // false = una trampa de foco se comió el Tab.
    expect(fireEvent.keyDown(continuar, { key: 'Tab' })).toBe(true);
  });

  it('si no se pudo consultar la aceptación, «Reintentar» no queda tapado', async () => {
    h.respuestas.mi_aceptacion_legal = () => ({ data: null, error: { message: 'Failed to fetch' } });
    volver();
    await screen.findByRole('button', { name: 'Reintentar' });
    await pausa();
    expect(capa()).toBeNull();
  });

  it('con aceptación vigente el resultado del pago sale como antes', async () => {
    h.respuestas.mi_aceptacion_legal = () => si();
    volver();
    await screen.findByText('¡Suscripción activada!');
    expect(screen.queryByRole('button', { name: 'Continuar' })).not.toBeNull();
    expect(titulo()).toBeNull();
  });
});
