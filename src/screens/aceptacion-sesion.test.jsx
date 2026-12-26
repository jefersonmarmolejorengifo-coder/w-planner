// @vitest-environment jsdom
// Aceptación 4: una acción con varios pasos, empezada por A, no sigue escribiendo cuando entra otra sesión.
// Supabase y fetch son dobles; sin red. Cada caso se corre con la misma persona (control: la escritura
// posterior SÍ ocurre) y con la sesión terminada (no ocurre). El cableado App → sesión va aparte.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, renderHook, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';

const h = vi.hoisted(() => ({ usuario: null, oyentes: [], log: [], frenos: {}, res: {} }));

vi.mock('../supabaseClient', () => {
  // Cada llamada queda en `log`; si hay un freno para esa clave, la respuesta espera.
  const paso = (clave) => {
    h.log.push(clave);
    const freno = h.frenos[clave]?.shift();
    return Promise.resolve(freno).then((r) => r ?? h.res[clave]?.() ?? { data: null, error: null });
  };
  const sesion = () => (h.usuario ? { user: h.usuario, access_token: `t-${h.usuario.id}` } : null);
  const cadena = (tabla) => {
    let op = 'select';
    const q = new Proxy({}, {
      get: (_, p) => {
        if (p === 'then') return (ok, ko) => paso(`${tabla}.${op}`).then(ok, ko);
        return () => { if (['insert', 'update', 'delete', 'upsert'].includes(p)) op = p; return q; };
      },
    });
    return q;
  };
  const canal = { on: () => canal, subscribe: () => canal, track: async () => {}, send: async () => {}, unsubscribe: () => {}, presenceState: () => ({}) };
  return {
    supabase: {
      auth: {
        getSession: () => paso('auth.getSession').then(() => ({ data: { session: sesion() }, error: null })),
        getUser: () => paso('auth.getUser').then(() => ({ data: { user: h.usuario }, error: null })),
        updateUser: () => paso('auth.updateUser'),
        onAuthStateChange: (f) => { h.oyentes.push(f); return { data: { subscription: { unsubscribe: () => {} } } }; },
        signOut: async () => ({ error: null }),
      },
      rpc: (n) => { const q = new Proxy({}, { get: (_, p) => (p === 'then' ? (ok, ko) => paso(`rpc.${n}`).then(ok, ko) : () => q) }); return q; },
      from: cadena,
      channel: () => canal,
      removeChannel: () => {},
    },
  };
});

const { supabase } = await import('../supabaseClient');
const { default: App } = await import('../ProductivityPlus.jsx');
const { ToastProvider } = await import('../ui/Toast.jsx');
const { ConfirmProvider } = await import('../ui/ConfirmDialog.jsx');
const { tomarSesion, terminarSesion } = await import('../lib/sesion.js');
const { getAuthJsonHeaders } = await import('../lib/authHeaders.js');
const { joinProjectByCode } = await import('../lib/joinProject.js');
const { useProjectConfig } = await import('../hooks/useProjectConfig.js');
const { useTasks } = await import('../hooks/useTasks.js');
const { useTaskFieldDefs } = await import('../hooks/useTaskFieldDefs.js');
const { useReferralSync } = await import('../hooks/useReferralSync.js');
const { default: SuperTarea } = await import('../features/tasks/SuperTaskCreatorModal.jsx');
const { default: BoardTab } = await import('../features/board/BoardTab.jsx');
const { default: TaskForm } = await import('../features/board/TaskForm.jsx');
const { default: ConfigTab } = await import('../features/config/ConfigTab.jsx');
const { default: Onboarding } = await import('../Onboarding.jsx');
const { default: Landing } = await import('../screens/ProjectLandingScreen.jsx');
const { default: PlansLauncher } = await import('../features/billing/PlansLauncher.jsx');

const Marco = ({ children }) => <ToastProvider><ConfirmProvider>{children}</ConfirmProvider></ToastProvider>;
const montar = (ui) => render(ui, { wrapper: Marco });
const gancho = (fn) => renderHook(fn, { wrapper: Marco });
const pausa = (ms = 30) => act(() => new Promise((r) => setTimeout(r, ms)));
const pend = () => { let soltar, fallar; const p = new Promise((a, b) => { soltar = a; fallar = b; }); return { p, soltar, fallar }; };
const frenar = (clave) => { const f = pend(); (h.frenos[clave] ??= []).push(f.p); return f; };
const veces = (clave) => h.log.filter((x) => x === clave).length;
const llego = (clave) => waitFor(() => expect(veces(clave)).toBeGreaterThan(0));
const soltarY = async (f, valor) => { await act(async () => { f.soltar(valor); }); await pausa(); };
const U = (id, extra = {}) => ({ id, email: `${id}@qa.test`, user_metadata: { full_name: id }, ...extra });
const emitir = (evento, usuario) => { h.usuario = usuario; act(() => h.oyentes.forEach((f) => f(evento, usuario ? { user: usuario, access_token: 't' } : null))); };
const boton = (nombre) => screen.getByRole('button', { name: nombre });

beforeEach(() => {
  Object.assign(h, { usuario: U('A'), oyentes: [], log: [], frenos: {}, res: {} });
  localStorage.clear();
  window.history.replaceState({}, '', '/app/');
  vi.stubGlobal('fetch', vi.fn(async (url, o) => { h.log.push(`fetch.${o?.method || 'GET'} ${url}`); await h.frenos[`fetch ${url}`]?.shift(); return new Response('{"ok":true}', { status: 200 }); }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  Element.prototype.scrollIntoView ??= () => {};
  for (const m of ['log', 'warn', 'error']) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

// ─── Casos: cada uno devuelve cuántas veces ocurrió la escritura posterior ───
const cambios = (guardar, siguiente, frenoEn) => async (cortar) => {
  h.res['task_types.insert'] = h.res['participants.insert'] = h.res['indicators.insert'] = () => ({ data: [{ id: 9 }], error: null });
  const r = gancho(() => useProjectConfig({ projectId: 5, project: {}, setProject() {} }));
  const f = frenar(frenoEn);
  let p; act(() => { p = r.result.current[guardar](siguiente); });
  await llego(frenoEn); cortar();
  await soltarY(f, { data: [{ id: 1 }], error: null }); await act(() => p);
  return h.log.filter((x) => /\.(insert|update|delete)$/.test(x)).length - 1;
};

const nuevaTarjetaConEnlace = async (frenoEn) => {
  h.res['super_tasks.select'] = () => ({ data: [{ id: 's1', title: 'SUPER', color: '#000000', target_aporte: 10 }], error: null });
  h.res['task_super_links.select'] = () => ({ data: [], error: null });
  h.res['rpc.claim_task_id'] = () => ({ data: 77, error: null });
  const createTask = vi.fn(async (t) => { h.log.push('createTask'); await h.frenos.createTask?.shift(); return t; });
  montar(<BoardTab tasks={[]} createTask={createTask} updateTask={async () => true} deleteTask={async () => {}} participants={[]} indicators={[]} currentUser={{}} weights={[]} taskTypes={[]} dimensions={[]} projectId={5} />);
  fireEvent.click(boton(/Nueva tarea/));
  await screen.findByText('SUPER');
  fireEvent.click(screen.getByText('SUPER').closest('div').querySelector('input[type=checkbox]'));
  const titulo = screen.getByPlaceholderText('Descripción breve...');
  fireEvent.change(titulo, { target: { value: 'Mi tarea' } });
  const f = frenar(frenoEn);
  fireEvent.click(boton(/^Guardar$/));
  await llego(frenoEn);
  return f;
};

const plantilla = async (frenoEn) => {
  h.res['project_templates.select'] = () => ({ data: [{ id: 1, name: 'PLANTILLA', tasks_schema: [{ title: 'ej' }], indicators: ['i'], config: {} }], error: null });
  h.res['rpc.create_project_secure'] = () => ({ data: { id: 7, name: 'Nuevo', owner_id: 'A' }, error: null });
  const listo = vi.fn();
  montar(<Landing authUser={U('A')} onProjectLoaded={listo} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Plantillas' }));
  fireEvent.click(await screen.findByText('PLANTILLA'));
  fireEvent.change(screen.getAllByPlaceholderText('Mínimo 4 caracteres...').at(-1), { target: { value: 'clave1' } });
  const f = frenar(frenoEn);
  fireEvent.click(boton(/Crear proyecto desde/));
  await llego(frenoEn);
  return { f, listo };
};

const informe = async () => {
  h.res['email_config.select'] = () => ({ data: { emails: ['x@qa.test'] }, error: null });
  h.res['email_config.update'] = () => ({ data: [{ id: 1 }], error: null });
  montar(<ConfigTab participants={[]} setParticipants={() => {}} indicators={[]} setIndicators={() => {}} taskTypes={[]} setTaskTypes={() => {}} dimensions={[]} setDimensions={() => {}} project={{ id: 5, name: 'P' }} onChangePin={async () => true} />);
  await screen.findByText(/x@qa.test/);
  const f = frenar('fetch /api/send-report');
  fireEvent.click(screen.getByRole('button', { name: /Enviar reporte|Generar/i }));
  await llego('fetch.POST /api/send-report');
  return f;
};

const CASOS = [
  ['participantes: entre dos altas', 1, cambios('saveParticipants', [{ id: 1, name: 'a' }, { id: 2, name: 'b' }], 'participants.insert'), 1],
  ['indicadores: entre dos altas', 1, cambios('saveIndicators', [{ id: 1, name: 'a' }, { id: 2, name: 'b' }], 'indicators.insert'), 1],
  ['tipos de tarea: entre dos altas', 1, cambios('saveTaskTypes', [{ name: 'a' }, { name: 'b' }], 'task_types.insert'), 1],
  ['historial tras actualizar la tarea', 1, async (cortar) => {
    const r = gancho(() => useTasks({ projectId: 5, dimensions: [], hasCustomFieldsSchema: true, activeUser: { name: 'A' }, taskFieldDefs: [] }));
    const t = { id: 1, title: 't', status: 'Sin iniciar', subtasks: [], updatedAt: 'y' };
    act(() => r.result.current.setTasks([t]));
    const f = frenar('tasks.update');
    let p; act(() => { p = r.result.current.updateTask({ ...t, status: 'En proceso' }); });
    await llego('tasks.update'); cortar(); await soltarY(f, { data: [{ updated_at: 'z' }], error: null }); await act(() => p);
    return veces('task_history.insert');
  }],
  ['campo personalizado', 1, async (cortar) => {
    h.res['task_field_defs.select'] = () => ({ data: [], error: null });
    h.res['task_field_defs.insert'] = () => ({ data: { id: 1 }, error: null });
    const r = gancho(() => useTaskFieldDefs(5));
    const f = frenar('task_field_defs.select');
    let p; act(() => { p = r.result.current.addTaskFieldDef({ key: 'k', label: 'K', type: 'text' }); });
    await llego('task_field_defs.select'); cortar(); await soltarY(f, { data: [], error: null }); await act(() => p);
    return veces('task_field_defs.insert');
  }],
  ['enlaces de la super-tarea', 1, async (cortar) => {
    h.res['super_tasks.insert'] = () => ({ data: { id: 's1' }, error: null });
    montar(<SuperTarea projectId={5} tasks={[{ id: 1, title: 'TT', status: 'Sin iniciar' }]} onCreated={() => {}} onClose={() => {}} />);
    fireEvent.change(screen.getByPlaceholderText('Ej: Lanzar app v1.0'), { target: { value: 'S' } });
    fireEvent.click(document.querySelector('input[type=checkbox]'));
    const f = frenar('super_tasks.insert');
    fireEvent.click(boton(/Crear super-tarea/));
    await llego('super_tasks.insert'); cortar(); await soltarY(f, { data: { id: 's1' }, error: null });
    return veces('task_super_links.insert');
  }],
  ['tarjeta nueva: tras reservar el número', 1, async (cortar) => {
    const f = await nuevaTarjetaConEnlace('rpc.claim_task_id'); cortar(); await soltarY(f, { data: 77, error: null });
    return veces('createTask');
  }],
  ['tarjeta nueva: enlaces tras crear', 1, async (cortar) => {
    const f = await nuevaTarjetaConEnlace('createTask'); cortar(); await soltarY(f);
    return veces('task_super_links.insert');
  }],
  ['peso del enlace (espera de 400 ms)', 1, async (cortar) => {
    h.res['super_tasks.select'] = () => ({ data: [{ id: 's1', title: 'SUPER', color: '#000000' }], error: null });
    h.res['task_super_links.select'] = () => ({ data: [{ super_task_id: 's1', weight: 1 }], error: null });
    montar(<TaskForm task={{ id: 3, title: 't', status: 'Sin iniciar', subtasks: [], indicators: [] }} setTask={() => {}} participants={[]} indicators={[]} taskTypes={[]} currentUser={{}} weights={[]} dimensions={[]} projectId={5} />);
    const peso = await screen.findByLabelText('peso de SUPER');
    fireEvent.change(peso, { target: { value: '0.5' } }); fireEvent.blur(peso);
    cortar(); await pausa(500);
    return veces('task_super_links.update');
  }],
  ['recorrido guiado: reintento sin completed_roles', 1, async (cortar) => {
    h.res['user_onboarding.select'] = () => ({ data: null, error: null });
    montar(<Onboarding supabase={supabase} authUser={U('A')} activeTab="board" setActiveTab={() => {}} projectId={1} isOwner justCreatedProjectId={1} />);
    const saltar = await screen.findByRole('button', { name: /Saltar|Omitir/i });
    await pausa();
    const antes = veces('user_onboarding.upsert');
    const f = frenar('user_onboarding.upsert');
    fireEvent.click(saltar);
    await waitFor(() => expect(veces('user_onboarding.upsert')).toBe(antes + 1));
    cortar(); await soltarY(f, { data: null, error: { code: '42703' } });
    return veces('user_onboarding.upsert') - antes - 1;
  }],
  ['informe manual: marca de último envío', 1, async (cortar) => {
    const f = await informe(); cortar(); await soltarY(f);
    return veces('email_config.update');
  }],
  ['referido: tras leer la sesión', 1, async (cortar) => {
    localStorage.setItem('wplanner_ref_code', JSON.stringify({ code: 'ABC123', captured_at: new Date().toISOString() }));
    const f = frenar('auth.getSession');
    gancho(() => useReferralSync(U('A')));
    await llego('auth.getSession'); cortar(); await soltarY(f);
    return veces('fetch.POST /api/capture-referral');
  }],
  ['mis tableros: fila de miembro', 1, async (cortar) => {
    localStorage.setItem('pp_project_id', '5');
    let n = 0;
    h.res['projects.select'] = () => ({ data: n++ ? { id: 5, name: 'CINCO', owner_id: 'A' } : [], error: null });
    const f = frenar('projects.select');
    montar(<Landing authUser={U('A')} onProjectLoaded={() => {}} />);
    await llego('projects.select'); cortar(); await soltarY(f);
    return veces('project_members.upsert');
  }],
  ['unirse por código sin RPC: fila de miembro', 1, async (cortar) => {
    h.res['rpc.join_project_by_invite_code'] = () => ({ data: null, error: { code: '42883' } });
    const f = frenar('projects.select');
    const p = joinProjectByCode('ABC', U('A'));
    await llego('projects.select'); cortar(); f.soltar({ data: { id: 5 }, error: null }); await p;
    return veces('project_members.upsert');
  }],
  ['crear sin RPC: miembro tras el alta de respaldo', 1, async (cortar) => {
    h.res['rpc.create_project_secure'] = () => ({ data: null, error: { code: '42883' } });
    montar(<Landing authUser={U('A')} onProjectLoaded={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Crear' }));
    fireEvent.change(screen.getByPlaceholderText('Ej: Equipo Comercial Q2'), { target: { value: 'Nuevo' } });
    fireEvent.change(screen.getAllByPlaceholderText('Mínimo 4 caracteres...').at(-1), { target: { value: 'clave1' } });
    const f = frenar('projects.insert');
    fireEvent.click(boton(/^Crear proyecto →/));
    await llego('projects.insert'); cortar(); await soltarY(f, { data: { id: 7 }, error: null });
    return veces('project_members.upsert');
  }],
  ['plantilla: indicadores tras las tareas de ejemplo', 1, async (cortar) => {
    const { f } = await plantilla('tasks.insert'); cortar(); await soltarY(f, { data: null, error: null });
    return veces('indicators.insert');
  }],
  ['cabeceras de /api (chat, retro, invitar, informes, pagos)', 1, async (cortar) => {
    const f = frenar('auth.getSession');
    const p = getAuthJsonHeaders().then(() => 1, () => 0);
    cortar(); f.soltar(); return p;
  }],
];

describe.each(CASOS)('%s', (_n, esperadas, caso) => {
  it('misma persona: la escritura posterior ocurre', async () => { expect(await caso(() => {})).toBe(esperadas); });
  it('sesión terminada: no ocurre', async () => { expect(await caso(() => terminarSesion())).toBe(0); });
});

describe.each([['misma persona', false, 1], ['sesión terminada', true, 0]])('error de red a mitad de una cadena (%s)', (_n, cortada, segundas) => {
  it('tras fallar la primera alta, la segunda solo sale con la misma sesión', async () => {
    h.res['indicators.insert'] = () => ({ data: [{ id: 9 }], error: null });
    const r = gancho(() => useProjectConfig({ projectId: 5, project: {}, setProject() {} }));
    const f = frenar('indicators.insert');
    let p; act(() => { p = r.result.current.saveIndicators([{ id: 1, name: 'a' }, { id: 2, name: 'b' }]); });
    await llego('indicators.insert'); if (cortada) terminarSesion();
    await act(async () => { f.soltar({ data: null, error: { message: 'Failed to fetch' } }); await p; });
    expect(veces('indicators.insert') - 1).toBe(segundas);
  });
});

it('plantilla: si A sale mientras van los indicadores, no abre el tablero ni lo guarda', async () => {
  const { f, listo } = await plantilla('indicators.insert');
  cleanup(); terminarSesion(); await soltarY(f, { data: null, error: null });
  expect(listo).not.toHaveBeenCalled(); expect(localStorage.getItem('pp_project_id')).toBeNull();
});

// ─── Cableado: qué avisos de sesión cortan una acción en curso ───
describe('App y la sesión', () => {
  const entrar = async () => {
    h.res['rpc.mi_aceptacion_legal'] = () => ({ data: { aceptada: h.usuario?.id === 'A', version: 'v', ruta: '/anterior' }, error: null });
    montar(<App />);
    await llego('rpc.mi_aceptacion_legal'); await pausa();
  };
  it.each([
    ['renovar el token', [['TOKEN_REFRESHED', 'A']], true],
    ['volver a la pestaña', [['SIGNED_IN', 'A']], true],
    ['cambiar metadatos', [['USER_UPDATED', 'A']], true],
    ['entra B', [['SIGNED_IN', 'B']], false],
    ['B llega al renovar token', [['TOKEN_REFRESHED', 'B']], false],
    ['A sale y no entra nadie', [['SIGNED_OUT', null]], false],
    ['A sale y vuelve a entrar', [['SIGNED_OUT', null], ['SIGNED_IN', 'A']], false],
  ])('%s', async (_n, avisos, sigueIgual) => {
    await entrar();
    const sigue = tomarSesion();
    for (const [e, id] of avisos) emitir(e, id ? U(id) : null);
    await pausa();
    expect(sigue()).toBe(sigueIgual);
  });

  const escribirNombre = async () => {
    h.usuario = U('A', { user_metadata: {} });
    await entrar();
    const caja = (await screen.findByText(/cómo te llamas/i)).closest('[role=dialog]');
    fireEvent.change(caja.querySelector('input'), { target: { value: 'Ana Lopez' } });
    const f = frenar('auth.updateUser');
    fireEvent.click([...caja.querySelectorAll('button')].at(-1));
    await llego('auth.updateUser');
    return f;
  };
  it.each([['A sale', [['SIGNED_OUT', null]]], ['A sale y vuelve', [['SIGNED_OUT', null], ['SIGNED_IN', 'A']]]])('nombre en camino y %s: no se propaga', async (_n, avisos) => {
    const f = await escribirNombre();
    for (const [e, id] of avisos) emitir(e, id ? U(id) : null);
    await soltarY(f, { data: {}, error: null });
    expect(veces('rpc.sync_my_name_across_projects')).toBe(0);
  });
  it('nombre en camino, la misma persona renueva y vuelve: se propaga', async () => {
    const f = await escribirNombre();
    for (const e of ['TOKEN_REFRESHED', 'SIGNED_IN', 'USER_UPDATED']) emitir(e, U('A', { user_metadata: {} }));
    await soltarY(f, { data: {}, error: null });
    expect(veces('rpc.sync_my_name_across_projects')).toBe(1);
  });
  it('error de red del nombre de A cuando ya está B: B no ve el aviso', async () => {
    const f = await escribirNombre();
    emitir('SIGNED_IN', U('B'));
    await pausa();
    await act(async () => { f.fallar(new Error('FALLO-DE-A')); }); await pausa();
    expect(document.body.textContent).not.toContain('FALLO-DE-A');
    expect(veces('rpc.sync_my_name_across_projects')).toBe(0);
  });

  it.each([['A sale y entra B', [['SIGNED_OUT', null], ['SIGNED_IN', 'B']]], ['B entra sin salida', [['SIGNED_IN', 'B']]]])('?join= de A sin aceptar, %s: B no queda unido', async (_n, avisos) => {
    window.history.replaceState({}, '', '/app/?join=ABC&x=1');
    h.res['rpc.mi_aceptacion_legal'] = () => ({ data: { aceptada: h.usuario?.id === 'B', version: 'v', ruta: '/anterior' }, error: null });
    montar(<App />);
    await llego('rpc.mi_aceptacion_legal'); await pausa();
    for (const [e, id] of avisos) emitir(e, id ? U(id) : null);
    await pausa();
    expect(veces('rpc.join_project_by_invite_code')).toBe(0);
    expect(window.location.search).toBe('?x=1');
  });
  it('quien llega sin sesión conserva su invitación y se une al entrar', async () => {
    window.history.replaceState({}, '', '/app/?join=ABC');
    h.usuario = null;
    h.res['rpc.mi_aceptacion_legal'] = () => ({ data: { aceptada: true, version: 'v', ruta: '/anterior' }, error: null });
    montar(<App />); await pausa();
    expect(window.location.search).toBe('?join=ABC');
    emitir('SIGNED_IN', U('C'));
    await llego('rpc.join_project_by_invite_code');
  });
});

// ─── Pago en camino ───
describe.each([['Wompi', 'true'], ['Mercado Pago de respaldo', 'false']])('pago (%s)', (_n, wompi) => {
  it.each([['misma persona', () => {}, U('A'), 1], ['sesión cerrada', () => terminarSesion(), null, 0], ['cerrada sin aviso todavía', () => {}, null, 0], ['entra B', () => terminarSesion(), U('B'), 0], ['B sin aviso todavía', () => {}, U('B'), 0]])('%s', async (_c, cortar, final, navegaciones) => {
    vi.stubEnv('VITE_WOMPI_CHECKOUT_ENABLED', wompi);
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, origin: 'http://x', assign, search: '', pathname: '/' });
    const url = wompi === 'true' ? '/api/subscription-portal' : '/api/mp-subscribe';
    const f = pend();
    vi.stubGlobal('fetch', vi.fn(async (u) => { h.log.push(`fetch ${u}`); await f.p; return new Response('{"mp_viva":false,"init_point":"x"}'); }));
    montar(<PlansLauncher cuenta="A" />);
    fireEvent.click(boton(/Planes/));
    fireEvent.click((await screen.findAllByRole('button', { name: /^Elegir / }))[0]);
    await waitFor(() => expect(h.log.some((x) => x.startsWith('fetch '))).toBe(true));
    expect(h.log).toContain(`fetch ${url}`);
    cortar(); h.usuario = final;
    await soltarY(f);
    expect(assign).toHaveBeenCalledTimes(navegaciones);
    vi.unstubAllEnvs();
  });
});
