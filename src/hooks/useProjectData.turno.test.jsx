// @vitest-environment jsdom
// F-10: tras CADA await de loadAllForProject, una carga vieja se descarta entera. Doble de Supabase; sin red.
import { it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

const h = vi.hoisted(() => ({ resp: null, inserts: [], canales: {} }));
vi.mock('../supabaseClient', () => ({
  supabase: {
    from: (tabla) => {
      const ops = [];
      let pid = null;
      const q = new Proxy({}, {
        get: (_, p) => (p === 'then'
          ? (ok, ko) => Promise.resolve().then(() => h.resp(tabla, ops, pid)).then(ok, ko)
          : (...a) => {
            ops.push(p);
            if (p === 'eq' && a[0] === 'project_id') pid = a[1];
            if (p === 'insert') { pid = a[0].project_id; h.inserts.push([tabla, pid]); }
            return q;
          }),
      });
      return q;
    },
    channel: (n) => { const c = { on: () => c, subscribe: (f) => { h.canales[n.split('-').at(-1)] = f; return c; } }; return c; },
    removeChannel: () => {},
  },
}));

const { useProjectData } = await import('./useProjectData');
const { ToastProvider } = await import('../ui/Toast.jsx');
const authUser = { id: 'A', email: 'a@qa.test', user_metadata: {} };
const ficha = (pid) => ({ id: pid, name: `P${pid}`, auth_user_id: 'A' });
const tarea = (pid) => ({ id: pid, title: `T${pid}`, start_date: '2026-12-01', end_date: '2026-12-02' });
const pausa = () => act(() => new Promise((r) => setTimeout(r, 10)));
const base = (tabla, ops, pid) => {
  if (tabla === 'tasks') return { data: [tarea(pid)], error: null };
  if (tabla === 'participants') return ops.includes('insert') ? { data: ficha(pid), error: null } : { data: [ficha(pid)], error: null };
  if (tabla === 'okrs') return { data: [{ id: pid }], error: null };
  if (tabla === 'key_results') return { data: [{ id: pid, okr_id: pid }], error: null };
  return { data: [], error: null };
};
beforeEach(() => {
  h.inserts = [];
  for (const m of ['warn', 'error']) vi.spyOn(console, m).mockImplementation(() => {});
});

const sinFicha = (tabla, ops) => tabla === 'participants' && !ops.includes('insert') && !ops.includes('maybeSingle');
// [nombre, qué consulta se cuelga, respuestas propias del tablero 1]
const awaits = [
  ['la carga en bloque', (t) => t === 'tasks', () => undefined],
  ['los resultados clave', (t) => t === 'key_results', () => undefined],
  ['el participante por defecto', (t, o) => t === 'participants' && o.includes('insert'), (t, o) => (sinFicha(t, o) ? { data: [], error: null } : undefined)],
  ['el alta del usuario', (t, o) => t === 'participants' && o.includes('insert'), (t, o) => (sinFicha(t, o) ? { data: [{ id: 50, name: 'otro' }], error: null } : undefined)],
  ['la relectura tras 23505', (t, o) => t === 'participants' && o.includes('maybeSingle'), (t, o) => {
    if (sinFicha(t, o)) return { data: [{ id: 50, name: 'otro' }], error: null };
    if (t === 'participants' && o.includes('insert')) return { data: null, error: { code: '23505' } };
    return undefined;
  }],
];
const montar = () => {
  const setActiveUser = vi.fn();
  return { setActiveUser, ...renderHook(() => useProjectData({ activeUser: null, setActiveUser }), { wrapper: ToastProvider }) };
};
const preparar = (cuelga, propias, falla) => {
  let soltar; const puerta = new Promise((r) => { soltar = r; });
  let colgada = false;
  h.resp = (t, o, pid) => {
    const r = (pid === 1 || t === 'key_results' && !colgada ? propias(t, o) : undefined) ?? base(t, o, pid ?? (colgada ? 2 : 1));
    if (!colgada && cuelga(t, o)) {
      colgada = true;
      return puerta.then(() => { if (falla) throw new Error('tarde'); return r; });
    }
    return r;
  };
  return { soltar: () => soltar(), colgada: () => colgada };
};

it.each(awaits.flatMap(([n, c, p]) => [[n, 'datos', c, p, false], [n, 'error', c, p, true]]))(
  'cambio de tablero con %s en camino (llega con %s): no toca nada de la carga nueva',
  async (_n, _f, cuelga, propias, falla) => {
    const d = preparar(cuelga, propias, falla);
    const { result, setActiveUser } = montar();
    let vieja;
    act(() => { vieja = result.current.loadAllForProject(1, { id: 1, owner_id: 'A' }, authUser); });
    await pausa();
    expect(d.colgada()).toBe(true);
    // La nueva también se queda en camino, para ver que la vieja no apaga su indicador.
    const antes = h.resp; let soltarNueva; const nueva = new Promise((r) => { soltarNueva = r; });
    h.resp = (t, o, pid) => (pid === 2 && t === 'tasks' ? nueva.then(() => base(t, o, 2)) : antes(t, o, pid));
    let segunda;
    act(() => { segunda = result.current.loadAllForProject(2, { id: 2, owner_id: 'A' }, authUser); });
    const inserciones = h.inserts.length;
    await act(async () => { d.soltar(); await vieja; });
    expect(result.current.loading).toBe(true);
    expect(setActiveUser).not.toHaveBeenCalled();
    expect(h.inserts.length).toBe(inserciones);
    await act(async () => { soltarNueva(); await segunda; });
    expect(result.current.loading).toBe(false);
    expect(result.current.tasks.map((x) => x.title)).toEqual(['T2']);
    expect(result.current.participants.map((x) => x.name)).toEqual(['P2']);
    expect(setActiveUser.mock.calls.map(([u]) => u.name)).toEqual(['P2']);
  },
);

it.each(awaits)('sesión cerrada con %s en camino: ni usuario activo ni más inserciones', async (_n, cuelga, propias) => {
  const d = preparar(cuelga, propias, false);
  const { result, setActiveUser, unmount } = montar();
  let vieja;
  act(() => { vieja = result.current.loadAllForProject(1, { id: 1, owner_id: 'A' }, authUser); });
  await pausa();
  expect(d.colgada()).toBe(true);
  const inserciones = h.inserts.length;
  unmount();
  await act(async () => { d.soltar(); await vieja; });
  expect(setActiveUser).not.toHaveBeenCalled();
  expect(h.inserts.length).toBe(inserciones);
});

it('recargar el mismo tablero sigue funcionando', async () => {
  h.resp = base;
  const { result } = montar();
  await act(() => result.current.loadAllForProject(1, { id: 1 }, authUser));
  h.resp = (t, o, pid) => (t === 'tasks' ? { data: [tarea(pid), tarea(3)], error: null } : base(t, o, pid ?? 1));
  await act(() => result.current.loadAllForProject(1, { id: 1 }, authUser));
  expect(result.current.tasks).toHaveLength(2);
  expect(result.current.loading).toBe(false);
});

it('tiempo real: el cierre del canal anterior no descarta ni mezcla la carga del tablero nuevo', async () => {
  h.resp = (t, o, pid) => base(t, o, pid ?? 2);
  const { result } = montar();
  act(() => result.current.setProjectId(1));
  await act(() => result.current.loadAllForProject(1, { id: 1 }, authUser));
  let p;
  act(() => { result.current.setProjectId(2); p = result.current.loadAllForProject(2, { id: 2 }, authUser); });
  await act(async () => { h.canales[1]('CLOSED'); h.canales[2]('SUBSCRIBED'); await p; });
  await pausa();
  expect(result.current.tasks.map((x) => x.title)).toEqual(['T2']);
  expect(result.current.loading).toBe(false);
});
