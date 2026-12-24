// @vitest-environment jsdom
// Seguridad E, punto 10: las correcciones de lint no cambian lo que hace cada pantalla tocada.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import NameCaptureModal from './NameCaptureModal.jsx';
import RoleAssignmentSection from './RoleAssignmentSection.jsx';
import Onboarding from './Onboarding.jsx';

afterEach(() => { cleanup(); document.body.innerHTML = ''; });

describe('NameCaptureModal: mismos nombres aceptados', () => {
  it.each([["María-José O'Neil Jr.", true], ['Ana Lucía', true], ['R2D2 robot', false], ['Ana\\Lu', false], ['Ana_Lu', false]])('%s', async (nombre, vale) => {
    const updateUser = vi.fn(async () => ({}));
    render(<NameCaptureModal supabase={{ auth: { updateUser }, rpc: async () => ({}) }} authUser={{ id: 'u', email: 'a@b.co', user_metadata: {} }} />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: nombre } });
    fireEvent.click(screen.getAllByRole('button').at(-1));
    if (vale) await waitFor(() => expect(updateUser).toHaveBeenCalledWith({ data: { full_name: nombre } }));
    else { await screen.findByText(/Usa solo letras/); expect(updateUser).not.toHaveBeenCalled(); }
  });
});

describe('RoleAssignmentSection: carga por tablero', () => {
  it('carga al montar, recarga al cambiar de tablero y enseña el error', async () => {
    const rpc = vi.fn(async (_f, { p_project_id: id }) => (id === 3 ? { error: { message: 'sin permiso' } } : { data: [{ user_id: `u${id}`, name: `Persona ${id}`, email: 'x@y.co', role: 'participant' }] }));
    const supabase = { rpc };
    const v = render(<RoleAssignmentSection supabase={supabase} projectId={1} />);
    expect(screen.getByText('Cargando miembros…')).toBeTruthy();
    await screen.findByText('Persona 1');
    v.rerender(<RoleAssignmentSection supabase={supabase} projectId={2} />);
    await screen.findByText('Persona 2');
    v.rerender(<RoleAssignmentSection supabase={supabase} projectId={2} />);
    v.rerender(<RoleAssignmentSection supabase={supabase} projectId={3} />);
    await screen.findByText('sin permiso');
    expect(rpc).toHaveBeenCalledTimes(3);
  });
});

describe('Onboarding: «Volver a ver tour»', () => {
  const montar = async ({ rol = 'participant', ...extra } = {}) => {
    const upsert = vi.fn(async () => ({}));
    const supabase = {
      from: () => ({ upsert, select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { completed_at: '2026-01-01', skipped: false, current_step: 3, completed_roles: ['participant'] } }) }) }) }),
      rpc: vi.fn(async () => ({ data: rol })),
    };
    const props = { supabase, authUser: { id: 'u' }, projectId: 1, activeTab: 'board', setActiveTab: vi.fn(), onForceHandled: vi.fn(), ...extra };
    const v = render(<Onboarding {...props} forceOpen={false} />);
    await waitFor(() => expect(supabase.rpc).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    return { upsert, props, pedir: (abrir, otros = {}) => v.rerender(<Onboarding {...props} {...otros} forceOpen={abrir} />) };
  };
  const paso = () => screen.queryByText(/Paso \d+ de \d+/)?.textContent ?? null;

  it('abre desde el paso 1, guarda una sola vez, avisa y se puede repetir', async () => {
    const { upsert, props, pedir } = await montar();
    expect(paso()).toBeNull();
    pedir(true);
    await waitFor(() => expect(paso()).toMatch(/Paso 1 de/));
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(upsert.mock.calls[0][0]).toEqual({ user_id: 'u', current_step: 0, completed_at: null, skipped: false });
    expect(props.onForceHandled).toHaveBeenCalledTimes(1);
    pedir(false);
    fireEvent.click(screen.getByRole('button', { name: /Siguiente|Empezar/ }));
    await waitFor(() => expect(paso()).toMatch(/Paso 2 de/));
    pedir(true);
    await waitFor(() => expect(paso()).toMatch(/Paso 1 de/));
    expect(upsert).toHaveBeenCalledTimes(3);
  });

  it('forceRole muestra el tour de ese rol; sin rol no abre ni guarda, pero avisa', async () => {
    const con = await montar();
    con.pedir(true, { forceRole: 'scrum_master' });
    await screen.findByText('Hola, Scrum Master');
    cleanup();
    const sin = await montar({ rol: null });
    sin.pedir(true);
    await waitFor(() => expect(sin.props.onForceHandled).toHaveBeenCalledTimes(1));
    expect(paso()).toBeNull();
    expect(sin.upsert).not.toHaveBeenCalled();
  });

  it('el foco del paso con objetivo se quita al volver a un paso sin objetivo', async () => {
    const v = await montar({ rol: 'scrum_master' });
    document.body.insertAdjacentHTML('beforeend', '<button data-tour="tab-sprints">s</button>');
    v.pedir(true);
    await waitFor(() => expect(paso()).toMatch(/Paso 1 de/));
    const foco = () => [...document.querySelectorAll('div')].some((d) => /wpPulse 1\.6s/.test(d.style.animation));
    expect(foco()).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: /Siguiente|Empezar/ }));
    await waitFor(() => expect(foco()).toBe(true));
    expect(v.props.setActiveTab).toHaveBeenCalledWith('sprints');
    fireEvent.click(screen.getByRole('button', { name: /Atrás|Anterior/ }));
    await waitFor(() => expect(paso()).toMatch(/Paso 1 de/));
    expect(foco()).toBe(false);
  });
});
