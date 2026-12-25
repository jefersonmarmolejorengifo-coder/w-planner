// Seguridad B: correo, límites y errores (contrato, puntos 1, 6 y 8). Sin red.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fakeDb, fakeRes, req, redFalsa } from '../supabase/tests/dobles.js';

const h = vi.hoisted(() => ({ admin: null, user: null }));
vi.mock('./_auth.js', async (orig) => ({
  ...(await orig()),
  getAuthenticatedUser: async () => ({ id: 'u1', email: 'owner@qa.test' }),
  assertProjectAccess: async () => ({ project: { id: 1 } }),
  createSupabase: () => h.user,
  createAdminClient: () => h.admin,
}));

const { default: sendReport } = await import('./send-report.js');
const { default: openRetro } = await import('./open-retro.js');
const { PIE_IA } = await import('./_email.js');
const { enforceRateLimit, errorPublico } = await import('./_auth.js');

let limite;
let red;
beforeEach(() => {
  vi.stubEnv('RESEND_API_KEY', 'doble');
  vi.stubEnv('REPORT_FROM_EMAIL', 'no-responder@qa.test');
  vi.stubEnv('CRON_SECRET', 'secreto-cron-doble');
  limite = { data: true };
  h.user = fakeDb();
  red = redFalsa(vi, [['api.resend.com', () => ({ id: 'x' })]]);
  for (const m of ['log', 'warn', 'error']) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const enviados = () => red.mock.calls.map(([, o]) => ({ ...JSON.parse(o.body), cabeceras: o.headers }));
const limites = () => h.admin.ops.filter((o) => o.rpc === 'check_rate_limit').map((o) => o.args);

describe('send-report (S2, B12)', () => {
  let copia;
  let conPlan;
  beforeEach(() => {
    copia = null;
    conPlan = true;
    h.admin = fakeDb((op) => {
      if (op.rpc === 'check_rate_limit') return limite;
      // Seguridad C (B-3): sin copia del servidor, el HTML del navegador exige plan.
      if (op.rpc === 'user_can_use_ia_on_project') return { data: conPlan };
      if (op.table === 'project_members') return { data: [{ email: 'Miembro@QA.test' }] };
      if (op.table === 'report_configs') return { data: [{ recipients: ['jefe@qa.test'] }] };
      if (op.table === 'email_config') return { data: [{ emails: ['viejo@qa.test'] }] };
      if (op.table === 'uso_ia') return { data: copia };
      return undefined;
    });
  });
  const enviar = async (extra = {}) => {
    const res = fakeRes();
    await sendReport(req({ projectId: 1, weekStart: '2026-12-01', weekEnd: '2026-12-07', emails: ['miembro@qa.test'], html: '<!doctype html><p>del navegador</p>', ...extra },
      { authorization: 'Bearer t' }), res);
    return res;
  };

  it.each([['fecha irreal', { weekStart: '2026-02-30' }], ['rango invertido', { weekStart: '2026-12-08' }],
    ['sin fecha', { weekEnd: undefined }], ['tipo heredado del prototipo', { reportType: 'constructor' }]])('%s: 400 sin enviar', async (_n, extra) => {
    expect((await enviar(extra)).statusCode).toBe(400);
    expect(red).not.toHaveBeenCalled();
  });

  it('destinatario ajeno: 403 sin enviar ni gastar cupo', async () => {
    const res = await enviar({ emails: ['miembro@qa.test', 'ajeno@mal.test'] });
    expect(res.statusCode).toBe(403);
    expect(red).not.toHaveBeenCalled();
    expect(limites()).toEqual([]);
  });

  it('miembro, dueño y correos guardados, con mayúsculas y duplicados', async () => {
    const res = await enviar({ emails: ['MIEMBRO@qa.test', 'miembro@qa.test', 'owner@qa.test', 'jefe@qa.test', 'viejo@qa.test'] });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ ok: true });
    const to = enviados()[0].to.map((c) => c.toLowerCase());
    expect(new Set(to).size).toBe(to.length);
  });

  it('20 al día por usuario, con el cliente service_role', async () => {
    await enviar();
    expect(limites()).toEqual([{ p_key: 'send-report:u1', p_max: 20, p_window_seconds: 86400 }]);
    expect(h.user.ops).toEqual([]);
  });

  it.each([['superado', { data: false }, 429], ['no consultable', { error: { message: 'sin base' } }, 503]])(
    'límite %s: %s sin enviar', async (_n, r, status) => {
      limite = r;
      expect((await enviar()).statusCode).toBe(status);
      expect(red).not.toHaveBeenCalled();
    });

  it.each([['la copia del servidor', '<!doctype html><html><body><p>del servidor</p></body></html>'], ['el HTML del navegador', null]])(
    '%s sale y se archiva con el pie de IA, una sola vez', async (_n, html) => {
      copia = html && { html };
      expect((await enviar()).statusCode).toBe(200);
      const archivo = h.admin.ops.find((o) => o.table === 'report_history').payload;
      for (const salida of [enviados()[0].html, archivo.html]) {
        expect(salida).toContain(html ? 'del servidor' : 'del navegador');
        expect(salida.split(PIE_IA)).toHaveLength(2);
      }
    });

  it('con copia del servidor: se envía esa y los costos salen de ella', async () => {
    copia = { html: '<!doctype html><p>del servidor</p><script>x()</script>', modelo: 'm-srv', tokens_input: 1, tokens_output: 2, cost_usd: 3 };
    await enviar({ modelUsed: 'falso', tokensInput: 999, costUsd: 999 });
    expect(enviados()[0].html).toContain('del servidor');
    expect(enviados()[0].html).not.toMatch(/navegador|<script/);
    const archivo = h.admin.ops.find((o) => o.table === 'report_history').payload;
    expect(archivo).toMatchObject({ model_used: 'm-srv', tokens_input: 1, tokens_output: 2, cost_usd: 3 });
  });

  it('sin copia: sanea lo del navegador y no guarda modelo ni costo', async () => {
    await enviar({ html: '<!doctype html><p onclick="x()">hola</p><script>x()</script>', modelUsed: 'falso', costUsd: 9 });
    expect(enviados()[0].html).not.toMatch(/<script|onclick/);
    expect(h.admin.ops.find((o) => o.table === 'report_history').payload).toMatchObject({ model_used: null, cost_usd: null });
  });

  it('sin copia y sin plan: 402, ni envía ni gasta cupo', async () => {
    conPlan = false;
    expect((await enviar()).statusCode).toBe(402);
    expect(red).not.toHaveBeenCalled();
    expect(limites()).toEqual([]);
  });

  it('HTML por encima de 300 KB: rechazado sin enviar', async () => {
    const res = await enviar({ html: `<!doctype html><p>${'a'.repeat(300_001)}</p>` });
    expect(res.statusCode).toBe(413);
    expect(red).not.toHaveBeenCalled();
  });
});

describe('open-retro', () => {
  let periodo;
  beforeEach(() => {
    periodo = { id: 5, notifications_sent: false, metadata: {} };
    h.admin = fakeDb((op) => {
      if (op.rpc === 'check_rate_limit') return limite;
      if (op.rpc === 'project_has_feature') return { data: true }; // seguridad C (B-3): abrir a mano exige plan
      if (op.table === 'sprints') return { data: { id: 3, project_id: 1, name: 'S' } };
      if (op.table === 'sprint_retro_periods') return { data: periodo };
      if (op.table === 'tasks') return { data: [{ responsible: 'A' }, { responsible: 'B' }] };
      if (op.table === 'project_members') return { data: [{ name: 'A', email: 'A@qa.test' }, { name: 'B', email: 'b@qa.test' }, { name: 'A', email: 'a@qa.test ' }] };
      return undefined;
    });
  });
  const abrir = async (headers = { authorization: 'Bearer t' }) => {
    const res = fakeRes();
    await openRetro(req({ sprintId: 3 }, headers), res);
    return res;
  };

  // Seguridad C (B-3): el límite diario es por usuario; recrear el tablero no lo reinicia.
  it('manual: límite por usuario (sin el tablero), y por sprint', async () => {
    await abrir();
    expect(limites()).toMatchObject([{ p_key: 'open-retro:u1', p_max: 20, p_window_seconds: 86400 }, { p_key: 'open-retro:sprint:3' }]);
  });

  it('no reenvía a quien ya la recibió y no duplica correos', async () => {
    periodo = { id: 5, notifications_sent: true, metadata: { notificados: ['a@qa.test'] } };
    await abrir();
    expect(enviados().map((e) => e.to)).toEqual([['b@qa.test']]);
  });

  it('avisada sin lista (anterior al cambio): no escribe a nadie', async () => {
    periodo = { id: 5, notifications_sent: true, metadata: null };
    expect((await abrir()).statusCode).toBe(200);
    expect(red).not.toHaveBeenCalled();
  });

  it('el cron no reabre una retro ya avisada', async () => {
    periodo = { id: 5, notifications_sent: true };
    expect((await abrir({ 'x-cron-secret': 'secreto-cron-doble' })).statusCode).toBe(200);
    expect(red).not.toHaveBeenCalled();
    expect(h.admin.ops.some((o) => o.op === 'upsert')).toBe(false);
  });

  it('límite no consultable: 503 sin enviar', async () => {
    limite = { error: { message: 'sin base' } };
    expect((await abrir()).statusCode).toBe(503);
    expect(red).not.toHaveBeenCalled();
  });
});

describe('límites y errores', () => {
  it.each([['rpc con error', fakeDb(() => ({ error: { message: 'x' } }))], ['sin cliente service_role', null]])(
    '%s: estricto 503; no estricto deja pasar', async (_n, db) => {
      await expect(enforceRateLimit(db, { key: 'k', max: 1, windowSeconds: 1, estricto: true })).rejects.toMatchObject({ status: 503 });
      await expect(enforceRateLimit(db, { key: 'k', max: 1, windowSeconds: 1 })).resolves.toBeUndefined();
    });

  it('B6: un 500 no expone el detalle', () => {
    expect(errorPublico(new Error('postgres://clave@host'))).toEqual({ status: 500, error: 'Error interno' });
  });
});
