// Dobles para las pruebas de la API (seguridad B). Sin red ni claves reales.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

// Cliente Supabase falso: cada consulta termina en `responder(op)`.
export function fakeDb(responder = () => undefined) {
  const ops = [];
  const hacer = (op) => {
    ops.push(op);
    return Promise.resolve({ data: null, error: null, ...(responder(op) || {}) });
  };
  const cadena = (op) => {
    let promesa;
    const q = new Proxy({}, {
      get(_, prop) {
        if (prop === 'then') return (ok, ko) => (promesa ??= hacer(op)).then(ok, ko);
        if (['insert', 'upsert', 'update', 'delete'].includes(prop)) {
          return (payload, opciones) => { Object.assign(op, { op: prop, payload, opciones }); return q; };
        }
        if (prop === 'select') return () => q;
        if (prop === 'single' || prop === 'maybeSingle') return () => q;
        return (...args) => { op.filtros.push([prop, ...args]); return q; };
      },
    });
    return q;
  };
  return {
    ops,
    from: (table) => cadena({ table, op: 'select', filtros: [] }),
    rpc: (rpc, args) => cadena({ rpc, args, filtros: [] }),
  };
}

export function fakeRes() {
  return {
    statusCode: null, body: null, headers: {},
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    setHeader(k, v) { this.headers[k] = v; },
    end() { return this; },
  };
}

export const req = (body, headers = {}, method = 'POST') => ({ method, headers, body, query: {} });

// fetch falso: lo que no tenga respuesta prevista hace fallar la prueba.
export function redFalsa(vi, rutas) {
  const f = vi.fn(async (url, opts = {}) => {
    for (const [patron, responder] of rutas) {
      if (String(url).includes(patron)) {
        const r = await responder(String(url), opts);
        return r instanceof Response ? r : new Response(JSON.stringify(r), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    }
    throw new Error(`red no prevista: ${url}`);
  });
  vi.stubGlobal('fetch', f);
  return f;
}

// Petición firmada como la manda el Hub.
export function reqHub(payload, secreto) {
  const raw = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  const emisor = new EventEmitter();
  Object.assign(emisor, {
    readable: true, method: 'POST',
    headers: {
      'x-hub-version': '1', 'x-app-slug': 'w-planner', 'x-timestamp': ts,
      'x-signature': crypto.createHmac('sha256', secreto).update(`w-planner.${ts}.${raw}`).digest('hex'),
    },
  });
  process.nextTick(() => { emisor.emit('data', Buffer.from(raw)); emisor.emit('end'); });
  return emisor;
}

// Petición firmada como la manda Mercado Pago.
export function reqMp(type, id, secreto, n = 'r1') {
  const v1 = crypto.createHmac('sha256', secreto).update(`id:${String(id).toLowerCase()};request-id:${n};ts:1;`).digest('hex');
  return req({ type, data: { id } }, { 'x-signature': `ts=1,v1=${v1}`, 'x-request-id': n });
}

// users_premium con memoria: una fila y el candado optimista por updated_at.
export function tablaPremium(inicial = null) {
  const t = { fila: inicial && { updated_at: 'v0', ...inicial }, escrituras: [], version: 0 };
  t.responder = (op) => {
    if (op.table !== 'users_premium') return undefined;
    if (op.op === 'select') return { data: t.fila && structuredClone(t.fila) };
    if (op.op === 'update') {
      const condiciones = op.filtros.filter(([f]) => f === 'eq');
      if (!t.fila || condiciones.some(([, col, v]) => col === 'updated_at' && v !== t.fila.updated_at)) return { data: [] };
    }
    t.escrituras.push(structuredClone(op.payload));
    t.fila = { ...t.fila, ...op.payload, updated_at: `v${++t.version}` };
    return { data: [{ user_id: t.fila.user_id }] };
  };
  return t;
}
