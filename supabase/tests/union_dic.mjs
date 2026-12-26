// Seguridad D (C-1 a C-7, D4 y casos borde): manejadores reales (Hub y Mercado Pago) sobre el SQL real. Todo lo exterior es un doble; otra red se rechaza.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const raiz = new URL('../../', import.meta.url);
const REST = `http://127.0.0.1:${process.argv[2]}`;
const JWT = 'secreto-doble-de-prueba-de-32-caracteres-o-mas';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const cuerpo = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ role: 'service_role', exp: 4102444800 })}`;
const clave = `${cuerpo}.${crypto.createHmac('sha256', JWT).update(cuerpo).digest('base64url')}`;
Object.assign(process.env, {
  SUPABASE_URL: 'http://db.doble', SUPABASE_ANON_KEY: 'doble', VITE_SUPABASE_URL: 'http://db.doble', VITE_SUPABASE_ANON_KEY: 'doble', SUPABASE_SERVICE_ROLE_KEY: clave, MP_ACCESS_TOKEN: 'doble',
  MP_WEBHOOK_SECRET: 'secreto-doble', HUB_WEBHOOK_SECRET: 'secreto-hub-doble', HUB_WEBHOOK_URL: '',
  VITE_WOMPI_CHECKOUT_ENABLED: 'false', // mp-subscribe solo opera como respaldo
});

let mp = {}, pagos = {}, creadas = 0;
// La sesión: la API la verifica contra las llaves públicas de auth, aquí un par propio.
const llaves = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const parte = `${b64({ alg: 'ES256', kid: 'doble' })}.${b64({ sub: '00000000-0000-0000-0000-00000000000e', email: 'new@qa.test', aud: 'authenticated', iss: 'http://db.doble/auth/v1', exp: 4102444800 })}`;
const SESION = `${parte}.${crypto.sign('sha256', Buffer.from(parte), { key: llaves.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
// PostgREST solo conoce el secreto doble: la misma sesión (mismo usuario) se le presenta firmada con él.
const cuerpoSesion = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: '00000000-0000-0000-0000-00000000000e', role: 'authenticated', exp: 4102444800 })}`;
const SESION_REST = `${cuerpoSesion}.${crypto.createHmac('sha256', JWT).update(cuerpoSesion).digest('base64url')}`;
const comoRest = (o) => {
  const headers = new Headers(o.headers);
  if (headers.get('authorization') === `Bearer ${SESION}`) headers.set('authorization', `Bearer ${SESION_REST}`);
  return { ...o, headers };
};
const real = globalThis.fetch;
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, o = {}) => {
  const u = String(url);
  if (u.startsWith('http://db.doble/auth/v1/')) return u.includes('jwks') ? json({ keys: [{ ...llaves.publicKey.export({ format: 'jwk' }), kid: 'doble', alg: 'ES256', use: 'sig' }] }) : json({ id: '00000000-0000-0000-0000-00000000000e', email: 'new@qa.test', aud: 'authenticated' });
  if (u.startsWith('http://db.doble/rest/v1')) return real(u.replace('http://db.doble/rest/v1', REST), comoRest(o));
  if (u.startsWith(REST)) return real(u, o);
  if (u.includes('/authorized_payments/')) return json({}, 404);
  if (u.includes('/v1/payments/')) return json(pagos[u.split('/').pop()]);
  if (u.includes('api.mercadopago.com/preapproval/')) {
    const id = u.split('/').pop();
    if (!mp[id]) return json({}, 404);
    if (o.method === 'PUT') mp[id] = { ...mp[id], status: 'cancelled' };
    return json(mp[id]);
  }
  if (u.includes('api.mercadopago.com/preapproval') && o.method === 'POST') {
    const id = `nuevo${++creadas}`;
    mp[id] = { id, status: 'pending', external_reference: JSON.parse(o.body).external_reference, date_created: new Date().toISOString() };
    return json({ id, init_point: 'https://mp.doble/x' });
  }
  throw new Error(`red no prevista: ${u}`);
};
console.log = console.warn = () => {};
const errores = [];
console.error = (...a) => errores.push(a.map(String).join(' '));
const salida = (s) => process.stdout.write(`${s}\n`);

const { default: mpWebhook } = await import(new URL('api/mp-webhook.js', raiz));
const { default: hub } = await import(new URL('api/webhooks/hub.js', raiz));
const { createAdminClient } = await import(new URL('api/_supabase.js', raiz));
const { planVivo } = await import(new URL('api/_auth.js', raiz));

const USER = '00000000-0000-0000-0000-00000000000e', CORREO = 'new@qa.test';
const db = createAdminClient();
const debe = ({ error, data }) => { if (error) throw new Error(error.message); return data; };

const res = () => ({ statusCode: null, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; }, setHeader() {}, end() { return this; } });
let n = 0;
async function avisoMp(type, id) {
  const req_id = `r${Date.now()}-${n++}`;
  const v1 = crypto.createHmac('sha256', 'secreto-doble').update(`id:${String(id).toLowerCase()};request-id:${req_id};ts:1;`).digest('hex');
  const r = res();
  await mpWebhook({ method: 'POST', headers: { 'x-signature': `ts=1,v1=${v1}`, 'x-request-id': req_id }, query: {}, body: { type, data: { id: String(id) } } }, r);
  return r;
}
async function avisoHub(payload) {
  const raw = JSON.stringify(payload), ts = String(Math.floor(Date.now() / 1000));
  const e = Object.assign(new EventEmitter(), { readable: true, method: 'POST', headers: {
    'x-hub-version': '1', 'x-app-slug': 'w-planner', 'x-timestamp': ts,
    'x-signature': crypto.createHmac('sha256', 'secreto-hub-doble').update(`w-planner.${ts}.${raw}`).digest('hex') } });
  process.nextTick(() => { e.emit('data', Buffer.from(raw)); e.emit('end'); });
  const r = res();
  await hub(e, r);
  return r;
}

const dia = (d) => new Date(Date.now() + d * 86_400_000).toISOString().replace(/\.\d+Z$/, 'Z');
const hoy = dia(0);
let serie = (Date.now() % 100_000) * 1000; // tampoco se repiten al correr dos veces sobre la misma base
// Cada corrida usa identificadores propios: los candados de idempotencia son por evento.
function escenario() {
  const k = ++serie;
  const h = (evento, id, extra = {}) => () => avisoHub({ evento, evento_id: `${id}-${k}`, app_slug: 'w-planner', cliente_email: CORREO,
    suscripcion_id: `s-${k}`, fecha: hoy, periodicidad: 'mensual', ...extra });
  return { k, h };
}
const pre = (id, tier, status = 'authorized', extra = {}) => ({ id, status, external_reference: `${USER}:${tier}`, date_created: dia(-20), ...extra });
const pago = (id, preapproval, tier, fecha, status = 'approved') => (pagos[id] = { id, preapproval_id: preapproval, external_reference: `${USER}:${tier}`,
  status, date_approved: fecha, date_created: fecha, transaction_amount: 0 });

const { default: portal } = await import(new URL('api/subscription-portal.js', raiz));
const { default: mpSubscribe } = await import(new URL('api/mp-subscribe.js', raiz));

const permutar = (a) => (a.length < 2 ? [a] : a.flatMap((x, i) => permutar([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p])));
const modos = (o) => [['simple', o], ['todo dos veces', [...o, ...o]], ['cada uno doble', o.flatMap((e) => [e, e])]];
const leer = async () => debe(await db.from('users_premium').select('tier,status,current_period_end,last_payment_at,mp_preapproval_id,metadata').eq('user_id', USER).maybeSingle());
const pedir = async (manejador, body = {}) => { const r = res(); await manejador({ method: 'POST', headers: { authorization: `Bearer ${SESION}` }, query: {}, body }, r); return r; };
const vivasMp = () => Object.entries(mp).filter(([, s]) => s.status === 'authorized').map(([id]) => id);

// Recorre el tiempo envejeciendo los datos. Da el plan en cada corte y avisa si la app no coincide con el cron.
// Con FILAS=<archivo> guarda la fila de la primera corrida de cada caso, para pintar el panel con datos reales.
const filas = [];
async function linea(cortes, titulo) {
  const salidaPlan = [], malos = [];
  let antes = 0;
  for (const c of cortes) {
    if (c > antes) debe(await db.rpc('qa_envejecer', { d: c - antes }));
    antes = c;
    const p = debe(await db.rpc('qa_plan'));
    salidaPlan.push(p.tier);
    if (titulo) filas.push({ titulo, corte: c, plan: p.tier, fila: await leer() });
    if ((p.app ?? 'free') !== p.tier && !(p.tier === 'free' && p.app === 'free')) malos.push(`+${c}d app=${p.app} plan=${p.tier}`);
    if (p.cupo !== p.cupo_tier[p.tier]) malos.push(`+${c}d cupo=${p.cupo} plan=${p.tier}`);
  }
  return { plan: salidaPlan.join(','), malos };
}

let fallos = 0;
const falla = (t) => { fallos++; salida(`  FALLA ${t}`); };

// ── Aceptación legal (WP-04): sin ella mp-subscribe no hace nada; falsificarla por la API falla; luego se acepta por la RPC real ──
{
  const porApi = (ruta, metodo, body) => real(`${REST}/${ruta}`, { method: metodo, headers: { authorization: `Bearer ${SESION_REST}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  const sin = await pedir(mpSubscribe, { tier: 'pro_power' });
  if (sin.statusCode !== 403 || creadas) falla(`aceptación: sin aceptar mp-subscribe dio ${sin.statusCode} y creó ${creadas}`);
  const fila = { user_id: USER, correo: CORREO, documento: 'terminos', version: '2000-01-01', aceptado_en: '2000-01-01' };
  for (const [metodo, ruta, body] of [['POST', 'aceptaciones_legales', fila], ['PATCH', `aceptaciones_legales?user_id=eq.${USER}`, { version: 'x' }], ['DELETE', `aceptaciones_legales?user_id=eq.${USER}`]]) {
    const r = await porApi(ruta, metodo, body);
    if (r.status !== 403) falla(`aceptación: ${metodo} por la API dio ${r.status}`);
  }
  const { version } = await (await porApi('rpc/mi_aceptacion_legal', 'POST', {})).json();
  const ok = await (await porApi('rpc/aceptar_textos_legales', 'POST', { p_version_vista: version })).json();
  if (ok.aceptada !== true) falla(`aceptación: no se pudo aceptar ${JSON.stringify(ok)}`);
  else salida('== aceptación legal: 403 sin ella, API sin escritura, aceptada por la RPC ==');
}

// preparar() → { previos, avisos }: previos van en orden fijo; avisos, en todos los órdenes y repetidos.
async function caso(titulo, nombres, preparar, { cortes = [0, 12, 32, 47], espera = null, exigirVisible = true } = {}) {
  const vistos = new Map(), otros = new Set();
  for (const orden of permutar(nombres)) {
    for (const [modo, eventos] of modos(orden)) {
      debe(await db.rpc('qa_vaciar'));
      mp = {}; pagos = {};
      const { avisos, previos = [] } = preparar();
      const malos = [];
      for (const p of previos) { const r = await p(); if (r && r.statusCode !== 200) malos.push(`previo:${r.statusCode}`); }
      for (const e of eventos) { const r = await avisos[e](); if (r && r.statusCode !== 200) malos.push(`${e}:${r.statusCode}`); }
      const fila = await leer();
      // Toda suscripción viva de MP tiene que seguir anotada en la fila, para verla y cancelarla.
      const anotado = JSON.stringify([fila?.mp_preapproval_id, fila?.metadata]);
      const perdidas = vivasMp().filter((id) => !anotado.includes(`"${id}"`));
      const vivas = vivasMp().join('+') || 'ninguna';
      // TRAS=1 (solo para FILAS): la fila que deja Cancelar en el momento, no 47 días después.
      if (process.env.TRAS && !vistos.size) { await pedir(portal); filas.push({ titulo, fila: await leer() }); }
      const t = await linea(cortes, process.env.FILAS && !vistos.size ? titulo : null);
      const portalRes = await pedir(portal);
      const sinCancelar = vivasMp();
      if (exigirVisible && perdidas.length) malos.push(`sin anotar: ${perdidas}`);
      if (sinCancelar.length) malos.push(`Cancelar (${portalRes.statusCode}) deja viva: ${sinCancelar}`);
      malos.push(...t.malos);
      const firma = `plan ${t.plan} · vivas MP ${vivas}`;
      vistos.set(firma, [...(vistos.get(firma) || []), `${orden.join('>')} (${modo})`]);
      for (const m of malos) otros.add(`${m}  [${orden.join('>')} (${modo})]`.replace(/\s+/g, ' '));
    }
  }
  const total = [...vistos.values()].flat().length;
  salida(`\n== ${titulo} == ${total} corridas, ${vistos.size} resultado(s); cortes +${cortes.join('/+')} d`);
  for (const [r, ordenes] of vistos) salida(`  ${r}   [${ordenes.length}] p. ej. ${ordenes[0]}`);
  if (vistos.size > 1) falla(`${titulo}: el resultado depende del orden de los avisos`);
  if (espera) for (const r of vistos.keys()) if (!r.startsWith(`plan ${espera} ·`)) falla(`${titulo}: se esperaba ${espera}, salió ${r}`);
  for (const m of [...otros].slice(0, 6)) falla(`${titulo}: ${m}`);
  if (otros.size > 6) salida(`  ... ${otros.size - 6} más`);
}

// ── Piezas ──
const filaMp = (tier, pagado, fin, extra = {}) => ({ tier, status: 'active', mp_preapproval_id: 'pre1', last_payment_at: dia(pagado), current_period_end: dia(fin),
  metadata: { provider: 'mercadopago', payment_id: 1, mp_status: 'approved' }, ...extra });
const conMp = (tier = 'pro_solo', pagado = -2, fin = 29) => { mp.pre1 = pre('pre1', tier); pago(1, 'pre1', tier, dia(pagado)); return () => sembrar(filaMp(tier, pagado, fin)); };
const sinPlan = (id, tier) => () => sembrar({ tier: 'free', status: 'pending', mp_preapproval_id: id, metadata: { mp_intentos: [{ id, tier }], mp_pendiente: { id, tier } } });
const sembrar = async (fila) => { debe(await db.from('users_premium').insert({ user_id: USER, ...fila })); };
// Abre una compra de MP sobre lo que haya (así la anota mp-subscribe).
const comprar = (id, tier) => async () => {
  const f = await leer();
  const intento = { id, tier, creado_en: new Date().toISOString() };
  const metadata = { ...f.metadata, mp_intentos: [...(f.metadata?.mp_intentos || []), intento], mp_pendiente: intento, target_tier: tier };
  debe(await db.from('users_premium').update({ metadata }).eq('user_id', USER));
};
const pay = (id) => () => avisoMp('payment', id);
const pa = (id) => () => avisoMp('subscription_preapproval', id);
const devolverMp = (id) => () => { pagos[id] = { ...pagos[id], status: 'refunded' }; return avisoMp('payment', id); };
const bajaMp = (id) => () => { mp[id] = { ...mp[id], status: 'cancelled' }; return avisoMp('subscription_preapproval', id); };
const cobro = (h, id, codigo, fecha, prox, extra = {}) => h('suscripcion.cobrada', id, { plan_codigo: codigo, fecha: dia(fecha), proximo_cobro: dia(prox), ...extra });
const solo = process.env.SOLO;
const C = async (t, ...a) => { if (!process.env.MATRIZ && (!solo || new RegExp(solo).test(t))) await caso(t, ...a); };

// ── C-1: la baja del Hub nunca es baja de MP ──
await C('C-1 MP > Hub > baja del Hub, con la renovación y el resumen de MP (mp_debajo)', ['cobroHub', 'bajaHub', 'renovMp', 'resumenMp'], () => {
  const { h } = escenario();
  const previo = conMp('pro_solo', -20, 11);
  pago(2, 'pre1', 'pro_solo', dia(0));
  mp.pre1.summarized = { last_charged_date: dia(0), charged_quantity: 2 };
  return { previos: [previo], avisos: { cobroHub: cobro(h, 'c1', 'propower', -1, 30), bajaHub: h('suscripcion.cancelada', 'b1'), renovMp: pay(2), resumenMp: pa('pre1') } };
}, { espera: 'pro_power,pro_power,pro_solo,free' });

await C('C-1 fila heredada del Hub SIN mp_debajo, baja del Hub y cobro de MP', ['bajaHub', 'renovMp', 'resumenMp'], () => {
  const { h, k } = escenario();
  mp.pre1 = pre('pre1', 'pro_solo'); mp.pre1.summarized = { last_charged_date: dia(0), charged_quantity: 2 };
  pago(2, 'pre1', 'pro_solo', dia(0));
  const heredada = () => sembrar({ tier: 'pro_power', status: 'active', mp_preapproval_id: 'pre1', last_payment_at: dia(-20), current_period_end: dia(10),
    metadata: { provider: 'wompi-hub', hub_evento_id: `c0-${k}`, hub_suscripcion_id: `s-${k}`, last_event: 'suscripcion.cobrada' } });
  return { previos: [heredada], avisos: { bajaHub: h('suscripcion.cancelada', 'b1'), renovMp: pay(2), resumenMp: pa('pre1') } };
}, { espera: 'pro_power,pro_solo,pro_solo,free' });

await C('Borde: MP > Hub > cancela Hub > vence > MP cobra', ['renovMp', 'resumenMp'], () => {
  const { h } = escenario();
  const previo = conMp('pro_solo', -20, 11);
  const despues = async () => {
    debe(await db.rpc('qa_envejecer', { d: 31 }));
    pago(2, 'pre1', 'pro_solo', dia(0)); mp.pre1.summarized = { last_charged_date: dia(0), charged_quantity: 2 };
  };
  return { previos: [previo, cobro(h, 'c1', 'propower', -1, 30), h('suscripcion.cancelada', 'b1'), despues], avisos: { renovMp: pay(2), resumenMp: pa('pre1') } };
}, { cortes: [0, 12, 40], espera: 'pro_solo,pro_solo,free' });

// ── C-2: renovación del Hub anterior a una compra mayor por MP ──
for (const [variante, sub] of [['con suscripcion_id', {}], ['Hub publicado, sin suscripcion_id', { suscripcion_id: undefined }]]) {
  await C(`C-2 Hub Pro + compra mayor por MP que ya existían; renueva el Hub (${variante})`, ['renovHub', 'pagoMp', 'preMp'], () => {
    const { h } = escenario();
    mp.pre2 = pre('pre2', 'pro_power', 'authorized', { date_created: dia(-1) }); pago(3, 'pre2', 'pro_power', dia(-1));
    return { previos: [cobro(h, 'c0', 'pro', -25, 5, sub), comprar('pre2', 'pro_power')],
      avisos: { renovHub: cobro(h, 'c1', 'pro', 0, 35, sub), pagoMp: pay(3), preMp: pa('pre2') } };
  }, { cortes: [0, 12, 40, 47], espera: 'pro_power,pro_power,pro_solo,free' });
}

// ── C-7 y bajas en las dos vías ──
await C('C-7 MP pagado debajo de un Hub que se cancela y vence, sin ningún cobro nuevo', ['cobroHub', 'bajaHub'], () => {
  const { h } = escenario();
  return { previos: [conMp('pro_solo', -2, 29)], avisos: { cobroHub: cobro(h, 'c1', 'propower', -1, 10), bajaHub: h('suscripcion.cancelada', 'b1') } };
}, { espera: 'pro_power,pro_solo,pro_solo,free' });

await C('C-7 el de debajo cancelado se respeta solo hasta su fecha', ['cobroHub', 'bajaHub', 'bajaMp'], () => {
  const { h } = escenario();
  return { previos: [conMp('pro_solo', -12, 18)], avisos: { cobroHub: cobro(h, 'c1', 'propower', -1, 10), bajaHub: h('suscripcion.cancelada', 'b1'), bajaMp: bajaMp('pre1') } };
}, { cortes: [0, 12, 17, 22], espera: 'pro_power,pro_solo,pro_solo,free' });

await C('Borde: ambas canceladas, el Hub (encima) acaba después', ['cobroHub', 'bajaHub', 'bajaMp'], () => {
  const { h } = escenario();
  return { previos: [conMp('pro_solo', -20, 11)], avisos: { cobroHub: cobro(h, 'c1', 'propower', -1, 30), bajaHub: h('suscripcion.cancelada', 'b1'), bajaMp: bajaMp('pre1') } };
}, { espera: 'pro_power,pro_power,free,free' });

await C('Borde: ambas canceladas, MP (encima) acaba después', ['pagoMp', 'bajaMp', 'bajaHub'], () => {
  const { h } = escenario();
  mp.pre2 = pre('pre2', 'pro_power', 'authorized', { date_created: dia(-1) }); pago(3, 'pre2', 'pro_power', dia(-1));
  return { previos: [cobro(h, 'c0', 'pro', -25, 5), comprar('pre2', 'pro_power')], avisos: { pagoMp: pay(3), bajaMp: bajaMp('pre2'), bajaHub: h('suscripcion.cancelada', 'b1') } };
}, { espera: 'pro_power,pro_power,free,free' });

// ── C-4: devoluciones ──
await C('C-4 se devuelve la compra de MP que estaba encima; debajo, Hub', ['pagoMp', 'preMp', 'devuelveMp'], () => {
  const { h } = escenario();
  mp.pre2 = pre('pre2', 'pro_power', 'authorized', { date_created: dia(-1) }); pago(3, 'pre2', 'pro_power', dia(-0.01));
  return { previos: [cobro(h, 'c0', 'pro', -5, 30), comprar('pre2', 'pro_power')], avisos: { pagoMp: pay(3), preMp: pa('pre2'), devuelveMp: devolverMp(3) } };
}, { cortes: [0, 12, 40], espera: 'pro_solo,pro_solo,free', exigirVisible: true });

await C('C-4 se devuelve la compra del Hub que estaba encima; debajo, MP', ['cobroHub', 'devuelveHub', 'preMp'], () => {
  const { h, k } = escenario();
  return { previos: [conMp('pro_solo', -2, 29)], avisos: { cobroHub: cobro(h, 'c1', 'propower', -1, 30), devuelveHub: h('pago.reembolsado', 'refund', { evento_id_original: `c1-${k}` }), preMp: pa('pre1') } };
}, { cortes: [0, 12, 47], espera: 'pro_solo,pro_solo,free' });

await C('C-4 se devuelve la de DEBAJO (MP); el Hub de encima sigue', ['cobroHub', 'devuelveMp'], () => {
  const { h } = escenario();
  return { previos: [conMp('pro_solo', -2, 29)], avisos: { cobroHub: cobro(h, 'c1', 'propower', -1, 10), devuelveMp: devolverMp(1) } };
}, { cortes: [0, 8, 20], espera: 'pro_power,pro_power,free' });

await C('C-4 se devuelve la de DEBAJO (Hub); la compra de MP sigue', ['pagoMp', 'preMp', 'devuelveHub'], () => {
  const { h, k } = escenario();
  mp.pre2 = pre('pre2', 'pro_power', 'authorized', { date_created: dia(-1) }); pago(3, 'pre2', 'pro_power', dia(-1));
  return { previos: [cobro(h, 'c0', 'pro', -5, 45), comprar('pre2', 'pro_power')], avisos: { pagoMp: pay(3), preMp: pa('pre2'), devuelveHub: h('pago.reembolsado', 'refund', { evento_id_original: `c0-${k}` }) } };
}, { cortes: [0, 12, 40], espera: 'pro_power,pro_power,free' });

await C('C-4 se devuelve la subida de MP; debajo, la suscripción de MP anterior', ['pagoMp', 'preMp', 'devuelve', 'bajaVieja'], () => {
  mp.pre2 = pre('pre2', 'pro_power', 'authorized', { date_created: dia(-0.02) }); pago(3, 'pre2', 'pro_power', dia(-0.01));
  return { previos: [conMp('pro_solo', -2, 29), comprar('pre2', 'pro_power')], avisos: { pagoMp: pay(3), preMp: pa('pre2'), devuelve: devolverMp(3), bajaVieja: pa('pre1') } };
}, { cortes: [0, 12, 47], espera: 'pro_solo,pro_solo,free' });

// ── C-3: aviso payment sin preapproval_id ──
const sinPre = (p, conPoi) => { const { preapproval_id, ...resto } = p; return conPoi ? { ...resto, point_of_interaction: { transaction_data: { subscription_id: preapproval_id } } } : resto; };
for (const conPoi of [true, false]) {
  await C(`C-3 cobro de la suscripción vieja sin preapproval_id (${conPoi ? 'con' : 'sin'} subscription_id), tras la compra nueva`, ['pagoMp', 'preMp', 'viejo'], () => {
    mp.pre2 = pre('pre2', 'pro_power', 'authorized', { date_created: dia(-0.02) }); pago(3, 'pre2', 'pro_power', dia(-0.02));
    pago(7, 'pre1', 'pro_solo', dia(-0.01)); pagos[7] = sinPre(pagos[7], conPoi);
    return { previos: [conMp('pro_solo', -2, 29), comprar('pre2', 'pro_power')], avisos: { pagoMp: pay(3), preMp: pa('pre2'), viejo: pay(7) } };
  }, { cortes: [0, 12], espera: 'pro_power,pro_power' });
}

// ── D4 (y B-1 a la vez) ──
for (const [nombre, evento] of [['baja', 'suscripcion.cancelada'], ['pausa', 'suscripcion.pausada']]) {
  await C(`D4 con MP vivo, ${nombre} del Hub y su cobro`, ['cobroHub', 'aviso'], () => {
    const { h } = escenario();
    return { previos: [conMp('pro_solo', -20, 11)], avisos: { cobroHub: cobro(h, 'c1', 'propower', -0.04, 30), aviso: h(evento, 'z1') } };
  }, { espera: 'pro_power,pro_power,free,free' });
}

// ── C-5: cortesía sobre un plan del Hub ──
await C('C-5 cortesía sobre plan vigente; llega un cobro viejo nunca visto (antes o después de repetirse)', ['viejo', 'repetido'], () => {
  const { h, k } = escenario();
  const cortesia = async () => { await new Promise((r) => setTimeout(r, 1100));
    debe(await db.from('users_premium').update({ tier: 'pro_power', status: 'active', current_period_end: null, metadata: { provider: 'wompi-hub', grant: 'comp', hub_evento_id: `c1-${k}` } }).eq('user_id', USER)); };
  return { previos: [cobro(h, 'c1', 'pro', -3, 27), cortesia], avisos: { viejo: cobro(h, 'c0', 'pro', -10, 20), repetido: cobro(h, 'c1', 'pro', -3, 27) } };
}, { cortes: [0, 60], espera: 'pro_power,pro_power' });

// ── Pro Team (pro_power > pro_team > pro_solo): al irse el mayor queda el otro ──
await C('Team: MP Team debajo de un Hub Power que se da de baja', ['cobroHub', 'bajaHub'], () => {
  const { h } = escenario();
  return { previos: [conMp('pro_team', -2, 29)], avisos: { cobroHub: cobro(h, 'c1', 'propower', -1, 10), bajaHub: h('suscripcion.cancelada', 'b1') } };
}, { espera: 'pro_power,pro_team,pro_team,free' });

await C('Team: MP Team manda sobre un Hub Solo, con la renovación de MP', ['cobroHub', 'renovMp'], () => {
  const { h } = escenario();
  const previo = conMp('pro_team', -20, 11);
  pago(2, 'pre1', 'pro_team', dia(0));
  return { previos: [previo], avisos: { cobroHub: cobro(h, 'c1', 'pro', -1, 30), renovMp: pay(2) } };
}, { cortes: [0, 12, 47], espera: 'pro_team,pro_team,free' });

await C('Team: se devuelve la compra de MP Team; queda el Hub Solo', ['cobroHub', 'devuelveMp'], () => {
  const { h } = escenario();
  return { previos: [conMp('pro_team', -2, 29)], avisos: { cobroHub: cobro(h, 'c1', 'pro', -1, 40), devuelveMp: devolverMp(1) } };
}, { cortes: [0, 12, 60], espera: 'pro_solo,pro_solo,free' });

await C('Team: Hub Team sobre MP Solo que se da de baja', ['cobroHub', 'bajaHub'], () => {
  const { h } = escenario();
  return { previos: [conMp('pro_solo', -2, 29)], avisos: { cobroHub: cobro(h, 'c1', 'proteam', -1, 10), bajaHub: h('suscripcion.cancelada', 'b1') } };
}, { espera: 'pro_team,pro_solo,pro_solo,free' });

await C('Team: MP Power sobre Hub Team, devuelta la compra de MP', ['pagoMp', 'preMp', 'devuelveMp'], () => {
  const { h } = escenario();
  mp.pre2 = pre('pre2', 'pro_power', 'authorized', { date_created: dia(-1) }); pago(3, 'pre2', 'pro_power', dia(-0.01));
  return { previos: [cobro(h, 'c0', 'proteam', -5, 30), comprar('pre2', 'pro_power')], avisos: { pagoMp: pay(3), preMp: pa('pre2'), devuelveMp: devolverMp(3) } };
}, { cortes: [0, 12, 40], espera: 'pro_team,pro_team,free' });

// Las dos vías renuevan en la misma corrida (la matriz renueva una por grupo).
await C('Team: compra y renovación de MP Team y del Hub Solo', ['mp1', 'mp2', 'h1', 'h2'], () => {
  const { h } = escenario();
  mp.pre2 = pre('pre2', 'pro_team', 'authorized', { date_created: dia(-40) });
  pago(3, 'pre2', 'pro_team', dia(-35)); pago(4, 'pre2', 'pro_team', dia(-4));
  return { previos: [sinPlan('pre2', 'pro_team')], avisos: { mp1: pay(3), mp2: pay(4), h1: cobro(h, 'h1', 'pro', -33, -3), h2: cobro(h, 'h2', 'pro', -3, 40) } };
}, { cortes: [0, 12, 40, 60], espera: 'pro_team,pro_team,pro_solo,free' });

// ── Compra y renovación de MP más un cobro del Hub (límite que declara la entrega) ──
const tresMp = (devuelto) => () => {
  const { h } = escenario();
  mp.pre2 = pre('pre2', 'pro_power', 'authorized', { date_created: dia(-30) });
  pago(3, 'pre2', 'pro_power', dia(-30)); pago(4, 'pre2', 'pro_power', dia(-0.01));
  const primero = devuelto ? () => { pagos[3] = { ...pagos[3], status: 'refunded' }; return avisoMp('payment', 3); } : pay(3);
  return { previos: [sinPlan('pre2', 'pro_power')], avisos: { primero, renov: pay(4), cobroHub: cobro(h, 'c1', 'pro', -15, 15), ...(devuelto ? { aprobado: () => { pagos[3] = { ...pagos[3], status: 'approved' }; return avisoMp('payment', 3); } } : {}) } };
};
await C('Límite: primer pago MP, renovación MP y cobro del Hub', ['primero', 'renov', 'cobroHub'], tresMp(false), { cortes: [0, 8, 25] });
await C('Límite: primer pago MP devuelto, renovación MP y cobro del Hub', ['primero', 'renov', 'cobroHub'], tresMp(true), { cortes: [0, 8, 25] });

// ── Compra cancelada antes de su primer pago ──
await C('Compra de MP cancelada con el primer pago en camino, sobre días del Hub', ['pagoMp', 'preCancelada'], () => {
  const { h } = escenario();
  mp.pre2 = pre('pre2', 'pro_power', 'cancelled', { date_created: dia(-0.02) }); pago(3, 'pre2', 'pro_power', dia(-0.01));
  return { previos: [cobro(h, 'c0', 'pro', -5, 10), h('suscripcion.cancelada', 'b0'), comprar('pre2', 'pro_power')], avisos: { pagoMp: pay(3), preCancelada: pa('pre2') } };
}, { cortes: [0, 12, 40], espera: 'pro_power,pro_power,free' });

// ── C-2: compra con la otra vía viva, y doble clic mientras llega la confirmación ──
if (!process.env.MATRIZ && (!solo || /409|clic/.test(solo))) {
  salida('\n== C-2 mp-subscribe con el Hub ==');
  const intentar = async (titulo, previos, quiere) => {
    debe(await db.rpc('qa_vaciar')); mp = {}; pagos = {};
    const { h } = escenario();
    for (const p of previos(h)) await p();
    const r = await pedir(mpSubscribe, { tier: 'pro_power' });
    salida(`  ${titulo}: ${r.statusCode}${r.statusCode === 409 ? ` "${r.body.error}"` : ''}`);
    if (r.statusCode !== quiere) falla(`${titulo}: ${r.statusCode}, se esperaba ${quiere}`);
  };
  await intentar('Hub activo', (h) => [cobro(h, 'c1', 'pro', -1, 30)], 409);
  await intentar('Hub en pausa con días', (h) => [cobro(h, 'c1', 'pro', -1, 30), h('suscripcion.pausada', 'p1')], 409);
  await intentar('Hub cancelado con días', (h) => [cobro(h, 'c1', 'pro', -1, 30), h('suscripcion.cancelada', 'b1')], 200);
  await intentar('Hub activo debajo de un plan de MP mayor', (h) => [sinPlan('pre2', 'pro_power'), () => { mp.pre2 = pre('pre2', 'pro_power', 'authorized', { date_created: dia(-1) }); pago(3, 'pre2', 'pro_power', dia(-1)); }, pay(3), cobro(h, 'c1', 'pro', -20, 10)], 409);

  const vistos = new Map();
  for (let i = 0; i < 15; i++) {
    debe(await db.rpc('qa_vaciar')); mp = {}; pagos = {};
    const { h } = escenario();
    const clics = [() => pedir(mpSubscribe, { tier: 'pro_power' }), () => pedir(mpSubscribe, { tier: 'pro_power' }), cobro(h, 'c1', 'pro', 0, 30)];
    const rs = await Promise.all((i % 2 ? [...clics].reverse() : clics).map((f, j) => new Promise((ok) => setTimeout(ok, (i % 5) * j * 7)).then(f)));
    const f = await leer();
    const despues = await pedir(mpSubscribe, { tier: 'pro_power' });
    const tier = debe(await db.rpc('qa_plan')).tier;
    const r = `codigos=${rs.map((x) => x.statusCode).sort().join('/')} plan=${tier} otro_clic=${despues.statusCode} fila=${f?.tier}/${f?.metadata?.provider}`;
    vistos.set(r, (vistos.get(r) || 0) + 1);
    if (tier !== 'pro_solo' || despues.statusCode !== 409) falla(`doble clic ${i}: ${r}`);
  }
  for (const [r, c] of vistos) salida(`  doble clic + cobro del Hub: ${r} [${c}]`);
}

// ── Tarea E: recetas D-1, hueco, D-4, D-5, punto 4 y el dato de la pantalla (punto 7) ──
const conHubEnv = async (f) => {
  const antes = process.env.HUB_WEBHOOK_URL;
  Object.assign(process.env, { HUB_APP_SLUG: 'w-planner', HUB_WEBHOOK_URL: 'https://hub.doble/api/webhooks/app' });
  try { return await f(); } finally { process.env.HUB_WEBHOOK_URL = antes; delete process.env.HUB_APP_SLUG; }
};
const ver = async () => { const r = res(); await portal({ method: 'GET', headers: { authorization: `Bearer ${SESION}` }, query: {} }, r); return r; };
const exigir = (titulo, real, quiere) => { const a = JSON.stringify(real), b = JSON.stringify(quiere); salida(`  ${titulo}: ${a}`); if (a !== b) falla(`${titulo}: ${a}, se esperaba ${b}`); };
const limpiar = async () => { debe(await db.rpc('qa_vaciar')); mp = {}; pagos = {}; };
const corre = async (pasos) => { for (const p of pasos) { const r = await p(); if (r && r.statusCode !== 200) falla(`preparación: ${r.statusCode}`); } };
const foto = async () => {
  const s409 = await pedir(mpSubscribe, { tier: 'pro_power' });
  const g = await conHubEnv(ver);
  return { compra: s409.statusCode, portal: g.statusCode, mp_viva: g.body.mp_viva, hub_viva: g.body.hub_viva };
};

if (!process.env.MATRIZ && (!solo || /recetas/.test(solo))) {
  salida('\n== E: recetas D-1, hueco, D-4 y punto 7 ==');
  for (const [v, sub] of [['con suscripcion_id', {}], ['sin suscripcion_id', { suscripcion_id: undefined }]]) {
    const receta = async (titulo, pasos, quiere) => {
      await limpiar();
      const { h, k } = escenario();
      await corre(pasos(h, k));
      exigir(`${titulo} (${v})`, await foto(), quiere);
    };
    const bloquea = { compra: 409, portal: 200, mp_viva: false, hub_viva: true };
    const libre = { compra: 200, portal: 200, mp_viva: false, hub_viva: false };
    await receta('D-1 devolución del Hub sin cancelación', (h, k) => [cobro(h, 'c1', 'pro', -1, 30, sub), h('pago.reembolsado', 'refund', { evento_id_original: `c1-${k}`, ...sub })], bloquea);
    await receta('D-1 devolución y después cancelación', (h, k) => [cobro(h, 'c1', 'pro', -1, 30, sub), h('pago.reembolsado', 'refund', { evento_id_original: `c1-${k}`, ...sub }), h('suscripcion.cancelada', 'b1', sub)], libre);
    await receta('Hueco: vencido hace 20 días sin constancia de baja', (h) => [cobro(h, 'c1', 'pro', -51, -20, sub)], bloquea);
    await receta('Hueco: vencido hace 20 días con baja', (h) => [cobro(h, 'c1', 'pro', -51, -20, sub), h('suscripcion.cancelada', 'b1', sub)], libre);
  }
  // D-1: Cancelar (MP, debajo de un Hub devuelto) no promete que no habrá más cobros.
  {
    await limpiar();
    const { h, k } = escenario();
    await corre([conMp('pro_solo', -2, 29), cobro(h, 'c1', 'propower', -1, 30), h('pago.reembolsado', 'refund', { evento_id_original: `c1-${k}` })]);
    const r = await pedir(portal);
    exigir('D-1 Cancelar con el Hub devuelto sin baja', { status: r.statusCode, cancelado: r.body.cancelado, mp: vivasMp().length }, { status: 200, cancelado: false, mp: 0 });
  }
  // D-4: basta una suscripción viva, aunque la cancelada llegue más lejos, en los dos órdenes.
  for (const inverso of [false, true]) {
    await limpiar();
    const { h } = escenario();
    const larga = [cobro(h, 'c1', 'pro', -10, 300, { suscripcion_id: 'larga' }), h('suscripcion.cancelada', 'b1', { suscripcion_id: 'larga' })];
    const corta = [cobro(h, 'c2', 'pro', -5, 25, { suscripcion_id: 'corta' })];
    await corre(inverso ? [...corta, ...larga] : [...larga, ...corta]);
    exigir(`D-4 cancelada que llega más lejos + viva (${inverso ? 'viva primero' : 'cancelada primero'})`, await foto(), { compra: 409, portal: 200, mp_viva: false, hub_viva: true });
  }
  // Punto 7: true, false y null; 200 y 503; solo la cuenta de la sesión.
  {
    await limpiar();
    exigir('punto 7 sin fila', await conHubEnv(ver).then((r) => [r.statusCode, r.body.mp_viva, r.body.hub_viva]), [200, false, false]);
    await corre([conMp('pro_solo', -2, 29)]);
    exigir('punto 7 MP vivo', await conHubEnv(ver).then((r) => [r.statusCode, r.body.mp_viva, r.body.hub_viva]), [200, true, false]);
    exigir('punto 7 sin panel del Hub (503)', await ver().then((r) => [r.statusCode, r.body.mp_viva, r.body.hub_viva]), [503, true, false]);
    exigir('punto 7 claves del cuerpo', Object.keys((await conHubEnv(ver)).body).sort(), ['hub_viva', 'mp_viva', 'url']);
    const anotado = globalThis.fetch;
    globalThis.fetch = (u, o) => (String(u).startsWith('http://db.doble/rest/v1') ? Promise.resolve(json({ message: 'caída doble' }, 500)) : anotado(u, o));
    try { exigir('punto 7 base caída', await conHubEnv(ver).then((r) => [r.statusCode, r.body.mp_viva, r.body.hub_viva]), [200, null, null]); } finally { globalThis.fetch = anotado; }
    const sinSesion = res(); await portal({ method: 'GET', headers: {}, query: {} }, sinSesion);
    exigir('punto 7 sin sesión', [sinSesion.statusCode, sinSesion.body.mp_viva, sinSesion.body.hub_viva], [401, undefined, undefined]);
    // La suscripción es de OTRA cuenta: la que consulta no la ve.
    await limpiar();
    debe(await db.from('users_premium').delete().eq('user_id', '00000000-0000-0000-0000-00000000000d'));
    debe(await db.from('users_premium').insert({ user_id: '00000000-0000-0000-0000-00000000000d', ...filaMp('pro_solo', -2, 29) }));
    exigir('punto 7 otra cuenta con MP vivo', await conHubEnv(ver).then((r) => [r.body.mp_viva, r.body.hub_viva]), [false, false]);
    debe(await db.from('users_premium').delete().eq('user_id', '00000000-0000-0000-0000-00000000000d'));
    // Pago abierto y nunca autorizado: no cuenta como vivo.
    await limpiar();
    await corre([sinPlan('pre2', 'pro_power')]);
    exigir('punto 7 pago abierto sin autorizar', (await conHubEnv(ver)).body.mp_viva, false);
  }
  // D-5: cobro de una suscripción no anotada. La "no más nueva" no cambia el plan y se puede cancelar.
  for (const [nombre, creada, previos] of [['más vieja', -400, () => [conMp('pro_solo', -2, 29)]], ['más nueva', -1, () => [conMp('pro_solo', -2, 29)]], ['sin plan vigente', -400, () => [conMp('pro_solo', -90, -60)]]]) {
    await limpiar();
    await corre(previos());
    mp.pre9 = pre('pre9', 'pro_power', 'authorized', { date_created: dia(creada) }); pago(9, 'pre9', 'pro_power', dia(-0.01));
    await corre([pay(9)]);
    const f = await leer();
    const obs = { fila: `${f.tier}/${f.mp_preapproval_id}`, plan: debe(await db.rpc('qa_plan')).tier, sin_origen: (f.metadata.mp_sin_origen || []).map((c) => c.sub) };
    // PO 24-dic (E-5 aceptado): el cobro de una suscripción más nueva, o sin nada vigente, sí da el plan.
    exigir(`D-5 suscripción ${nombre}`, obs, nombre === 'más vieja'
      ? { fila: 'pro_solo/pre1', plan: 'pro_solo', sin_origen: ['pre9'] } : { fila: 'pro_power/pre9', plan: 'pro_power', sin_origen: [] });
    await pedir(portal);
    exigir(`D-5 Cancelar (${nombre}) no deja viva`, vivasMp(), []);
  }
}

// Punto 4 más allá de la subida: dos compras abiertas y pagadas y devuelta la última.
if (!process.env.MATRIZ && (!solo || /dos compras/.test(solo))) {
  const vistos = new Map(), planes = new Set();
  for (const orden of permutar(['a', 'b', 'dev'])) for (const [modo, eventos] of modos(orden)) {
    await limpiar();
    mp.pre1 = pre('pre1', 'pro_solo', 'authorized', { date_created: dia(-0.05) }); mp.pre2 = pre('pre2', 'pro_power', 'authorized', { date_created: dia(-0.02) });
    pago(1, 'pre1', 'pro_solo', dia(-0.04)); pago(3, 'pre2', 'pro_power', dia(-0.01));
    await corre([sinPlan('pre1', 'pro_solo'), comprar('pre2', 'pro_power')]);
    const av = { a: pay(1), b: pay(3), dev: devolverMp(3) };
    for (const e of eventos) await av[e]();
    const vivas = vivasMp();
    const plan = debe(await db.rpc('qa_plan')).tier;
    planes.add(plan);
    vistos.set(`plan ${plan} vivas ${vivas.join('+') || 'ninguna'}`, `${orden.join('>')} (${modo})`);
    if (vivas.length > 1) falla(`dos compras, devuelta la última: quedan ${vivas} [${orden.join('>')} (${modo})]`);
  }
  salida('\n== E: dos compras de MP pagadas y devuelta la última ==');
  for (const [r, p] of vistos) salida(`  OBS ${r}  p. ej. ${p}`);
  if (planes.size > 1) falla('dos compras, devuelta la última: el plan depende del orden');
}

// ── Tarea E: todas las permutaciones de compra, renovación, baja, pausa y devolución de las dos vías ──
// Se lanza aparte (MATRIZ=1). El esperado no sale del código probado juntando vías: cada vía se mide SOLA, en orden
// natural, y el combinado debe ser en cada corte el mayor de las dos (regla del PO).
if (process.env.MATRIZ) {
  const RANGO = { free: 0, pro_solo: 1, pro_team: 2, pro_power: 3 };
  const CORTES = [0, 12, 32, 47];
  const TERM = ['nada', 'baja', 'pausa', 'devol'];
  const COMBOS = { 'MP>Hub': ['pro_power', 'pro'], 'Hub>MP': ['pro_solo', 'propower'], 'igual, mismo instante': ['pro_solo', 'pro'], 'MP>Hub sin suscripcion_id': ['pro_power', 'pro'] };
  // forma A: MP compra+renovación, Hub compra. forma B: MP compra, Hub compra+renovación. Luego, el final de cada vía.
  const montar = (combo, forma, tm, th) => () => {
    const [tmp, thub] = COMBOS[combo];
    const sub = /sin susc/.test(combo) ? { suscripcion_id: undefined } : {};
    const { h, k } = escenario();
    const instante = dia(-4);
    mp.pre2 = pre('pre2', tmp, 'authorized', { date_created: dia(-40) });
    const fechas = forma === 'A' ? [dia(-35), instante] : [instante];
    fechas.forEach((f, i) => pago(3 + i, 'pre2', tmp, f));
    const ultimo = 3 + fechas.length - 1;
    const av = {};
    fechas.forEach((f, i) => { av[`mp${i + 1}`] = pay(3 + i); });
    const hubs = forma === 'A' ? [['h1', -6, 25]] : [['h1', -33, -3], ['h2', -3, 40]];
    for (const [id, f, p] of hubs) av[id] = cobro(h, id, thub, f, p, { ...sub, ...(/instante/.test(combo) && id === hubs.at(-1)[0] ? { fecha: instante } : {}) });
    if (tm === 'baja') av.mpFin = bajaMp('pre2');
    if (tm === 'pausa') av.mpFin = () => { mp.pre2 = { ...mp.pre2, status: 'paused' }; return avisoMp('subscription_preapproval', 'pre2'); };
    if (tm === 'devol') av.mpFin = devolverMp(ultimo);
    if (th === 'baja') av.hubFin = h('suscripcion.cancelada', 'z', sub);
    if (th === 'pausa') av.hubFin = h('suscripcion.pausada', 'z', sub);
    if (th === 'devol') av.hubFin = h('pago.reembolsado', 'refund', { ...sub, evento_id_original: `${hubs.at(-1)[0]}-${k}` });
    return av;
  };
  const correr = async (preparar, previos, orden) => {
    await limpiar();
    const av = preparar();
    await corre(previos);
    const malos = [];
    for (const e of orden) { const r = await av[e](); if (r && r.statusCode !== 200) malos.push(`${e}:${r.statusCode}`); }
    const vivas = vivasMp();
    const fila = await leer();
    const t = await linea(CORTES);
    return { plan: t.plan.split(','), vivas: vivas.join('+') || 'ninguna', fila, malos: [...malos, ...t.malos] };
  };
  const nombres = (preparar) => { mp = {}; pagos = {}; return Object.keys(preparar()); };
  const cache = new Map();
  let corridas = 0, grupos = 0, malosGrupos = 0;
  const [parte, partes] = (process.env.PARTE || '0/1').split('/').map(Number);
  let indice = -1;
  for (const combo of Object.keys(COMBOS)) for (const forma of ['A', 'B']) for (const tm of TERM) for (const th of TERM) {
    if (++indice % partes !== parte) continue;
    if (/sin susc/.test(combo) && forma === 'A') continue;
    const preparar = montar(combo, forma, tm, th);
    const todos = nombres(preparar);
    const titulo = `${combo} · forma ${forma} · MP ${tm} · Hub ${th}`;
    const sola = async (via) => {
      const suyos = todos.filter((e) => e.startsWith(via)).sort((a, b) => a.endsWith('Fin') - b.endsWith('Fin') || a.localeCompare(b));
      const clave = `${combo}·${forma}·${via}·${via === 'mp' ? tm : th}`;
      if (!cache.has(clave)) {
        const previos = via === 'mp' ? [sinPlan('pre2', COMBOS[combo][0])] : [];
        const rs = [];
        for (const orden of permutar(suyos)) rs.push({ orden, ...(await correr(preparar, previos, orden)) });
        const distintos = new Set(rs.map((r) => `${r.plan} ${r.vivas}`));
        if (distintos.size > 1) falla(`vía sola ${clave} depende del orden: ${[...distintos].join(' | ')}`);
        salida(`  sola ${clave}: ${rs[0].plan.join(',')} · vivas ${rs[0].vivas}`);
        cache.set(clave, rs[0]);
      }
      return cache.get(clave);
    };
    const m = await sola('mp'), hu = await sola('h');
    const quiere = m.plan.map((t, i) => (RANGO[t] >= RANGO[hu.plan[i]] ? t : hu.plan[i])).join(',');
    const otros = new Map();
    let n = 0, i = 0;
    for (const orden of permutar(todos)) {
      const tandas = [['', orden]];
      if (i++ % Number(process.env.REPETIDOS || 1) === 0) tandas.push(['doble', orden.flatMap((e) => [e, e])]);
      for (const [modo, eventos] of tandas) {
        const r = await correr(preparar, [sinPlan('pre2', COMBOS[combo][0])], eventos);
        n++;
        const mal = [...r.malos];
        if (r.plan.join(',') !== quiere) mal.push(`plan ${r.plan}`);
        if (r.vivas !== m.vivas) mal.push(`vivas MP ${r.vivas} (sola: ${m.vivas})`);
        for (const x of mal) { const v = otros.get(x) || [0, `${orden.join('>')} ${modo}`]; v[0]++; otros.set(x, v); }
      }
    }
    corridas += n; grupos++;
    salida(`== ${titulo}: ${n} corridas, esperado ${quiere}${otros.size ? '' : ' · OK'}`);
    if (otros.size) { malosGrupos++; for (const [x, [c, ej]] of [...otros].slice(0, 5)) falla(`${titulo}: ${x} [${c}] p. ej. ${ej}`); }
  }
  salida(`\nMATRIZ ${parte}/${partes}: ${grupos} grupos, ${corridas} corridas combinadas, ${malosGrupos} grupos con fallo`);
}

salida(`\nerrores registrados por la API: ${errores.length}`);
for (const e of [...new Set(errores.map((x) => x.replace(/\d{5,}/g, 'N').slice(0, 160)))].slice(0, 8)) salida(`  ${e}`);
if (process.env.FILAS) (await import('node:fs')).writeFileSync(process.env.FILAS, JSON.stringify(filas, null, 1));
salida(`FALLOS: ${fallos}`);
process.exit(fallos ? 1 : 0);
