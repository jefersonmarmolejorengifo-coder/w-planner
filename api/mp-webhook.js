// Webhook de Mercado Pago. Recibe notificaciones de cambios en preapprovals
// y pagos autorizados; consulta la API de MP para obtener el estado real;
// actualiza users_premium en consecuencia.
//
// Configura en MP Dashboard: https://www.mercadopago.com.co/developers/panel
//   URL: https://w-planner.vercel.app/api/mp-webhook
//   Eventos: subscription_preapproval, subscription_authorized_payment

import { applyCors, createAdminClient, fetchWithTimeout, finPagado, finPeriodoPagado, planVivo } from "./_auth.js";
import { notificarPagoAlHub } from "./_hub-client.js";
import crypto from "node:crypto";

export const config = { runtime: "nodejs", maxDuration: 30 };

// Verifica la firma HMAC-SHA256 que Mercado Pago envía en la cabecera
// `x-signature` (formato: "ts=<unix>,v1=<hex>"). El manifest que MP firma es
//   id:<data.id>;request-id:<x-request-id>;ts:<ts>;
// (data.id en minúsculas si es alfanumérico). Devuelve true sólo si la firma
// coincide. Si MP_WEBHOOK_SECRET no está configurado, devuelve null (modo
// retrocompatible: el caller decide, pero loguea una advertencia crítica).
export function verifyMpSignature(req, dataId) {
  const secret = process.env.MP_WEBHOOK_SECRET;
  if (!secret) return null; // no configurado todavía

  const sigHeader = req.headers["x-signature"] || "";
  const requestId = req.headers["x-request-id"] || "";
  if (!sigHeader) return false;

  // Parse "ts=...,v1=..."
  let ts = null, v1 = null;
  for (const part of String(sigHeader).split(",")) {
    const [k, v] = part.split("=").map((s) => (s || "").trim());
    if (k === "ts") ts = v;
    else if (k === "v1") v1 = v;
  }
  if (!ts || !v1) return false;

  const id = String(dataId ?? "").toLowerCase();
  const manifest = `id:${id};request-id:${requestId};ts:${ts};`;
  const expected = crypto.createHmac("sha256", secret).update(manifest).digest("hex");

  // Comparación en tiempo constante.
  try {
    const a = Buffer.from(expected, "hex");
    const b = Buffer.from(v1, "hex");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

async function fetchPreapproval(id, token) {
  const r = await fetchWithTimeout(`https://api.mercadopago.com/preapproval/${id}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!r.ok) throw new Error(`MP preapproval fetch failed: ${r.status}`);
  return r.json();
}

// El aviso subscription_authorized_payment trae el id de la FACTURA de la
// suscripción, no el del pago: el pago va dentro. Devuelve null si la factura aún
// no tiene pago. Si MP no la reconoce como factura, se trata como id de pago.
async function fetchPagoDeFactura(id, token) {
  const r = await fetchWithTimeout(`https://api.mercadopago.com/authorized_payments/${id}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (r.status === 404 || r.status === 400) return fetchPayment(id, token);
  if (!r.ok) throw new Error(`MP authorized_payment fetch failed: ${r.status}`);
  const factura = await r.json();
  if (!factura?.payment?.id) return null;
  const pago = await fetchPayment(factura.payment.id, token);
  return { ...pago, preapproval_id: pago?.preapproval_id || factura.preapproval_id };
}

async function fetchPayment(id, token) {
  const r = await fetchWithTimeout(`https://api.mercadopago.com/v1/payments/${id}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!r.ok) throw new Error(`MP payment fetch failed: ${r.status}`);
  return r.json();
}

// Mapea el status de MP al status interno.
export function mapStatus(mpStatus) {
  switch ((mpStatus || "").toLowerCase()) {
    case "authorized": return "active";
    case "paused":     return "past_due";
    case "cancelled":  return "cancelled";
    case "pending":    return "pending";
    default:           return "pending";
  }
}

// Consulta y cancelación caben juntas en los 30 s de la función.
const PLAZO_CANCELAR_MS = 6000;

// Cancela una suscripción en MP. Devuelve { estado, pa }:
//   'cancelada'  ya no cobra (`existia: false` si MP no la conoce);
//   'pendiente'  nunca se autorizó: no hay nada que cancelar.
// Lanza si no se pudo; `err.pa` lleva la suscripción si alcanzó a leerse.
export async function cancelarPreapproval(id, token) {
  const url = `https://api.mercadopago.com/preapproval/${encodeURIComponent(id)}`;
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
  const actual = await fetchWithTimeout(url, { headers }, PLAZO_CANCELAR_MS);
  if (actual.status === 404) return { estado: "cancelada", existia: false };
  if (!actual.ok) throw new Error(`consulta ${actual.status}`);
  const pa = await actual.json();
  if (pa.status === "pending") return { estado: "pendiente", pa };
  if (pa.status === "cancelled") return { estado: "cancelada", existia: true, pa };
  try {
    const baja = await fetchWithTimeout(url, { method: "PUT", headers, body: JSON.stringify({ status: "cancelled" }) }, PLAZO_CANCELAR_MS);
    if (baja.status === 404) return { estado: "cancelada", existia: false };
    const cuerpo = await baja.json().catch(() => ({}));
    if (!baja.ok || cuerpo.status !== "cancelled") throw new Error(`cancelación ${baja.status}`);
    return { estado: "cancelada", existia: true, pa: { ...pa, ...cuerpo } };
  } catch (e) {
    throw Object.assign(e, { pa });
  }
}

// ── Cambios de plan ───────────────────────────────────────────────────────────
// La vigencia la decide la base (plan_vigente). Aquí solo se guarda lo que pasó,
// con tres reglas: last_payment_at y el fin de periodo salen solo de pagos
// aprobados, un aviso solo afecta al plan que su suscripción sostiene, y una baja
// o pausa conserva lo ya pagado.
//
// Un usuario puede tener varias suscripciones de MP. users_premium.metadata lleva
// la cuenta; un cobro del Hub conserva estas claves (20261222150000):
//   mp_intentos   compras abiertas: [{ id, tier, creado_en, autorizado_en }]; con `cancelado` o
//                 `pausado_en`, la baja o la pausa llegó antes que su primer pago, que aún
//                 puede venir en camino
//   mp_pendiente  la que espera su primer pago o, si no hay, la última abierta
//   mp_retiradas  { id: estado } de las que ya no sostienen el plan: 'anterior' (hay
//                 otra compra abierta encima), 'falta' (por cancelar en MP),
//                 'desconocida' (cobró sin saberse su origen), 'cancelada'
//   mp_desde      primer pago de la suscripción actual
//   mp_devueltos  cobros devueltos: [{ id, sub, fecha }]
//   mp_sin_origen cobros sin suscripción (o de una que no estaba anotada, `sub`):
//                 [{ id, fecha, estado, sub }]
//   mp_debajo     el plan de MP que no ocupa la fila: la tiene otro del Hub o de MP
//   hub_debajo    lo pone la base: resumen del plan del Hub que hay debajo
// Con un plan de cada vía vale el mayor, ocupe la fila cuál la ocupe: lo decide
// plan_actual (20261222140000) al leer.
const CLAVES_MP = ["mp_intentos", "mp_pendiente", "mp_retiradas", "mp_desde", "mp_devueltos", "mp_sin_origen"];

// Plazo para que llegue el primer pago de una autorización. Pasado, se puede
// volver a comprar: un pago que nunca llega no bloquea para siempre.
const ESPERA_PRIMER_PAGO_MS = 24 * 3600_000;

// El resumen de MP solo trae la fecha del último cobro. Hasta este plazo después de
// un cobro devuelto habla de ese mismo; el siguiente llega al mes.
const MISMO_COBRO_MS = 20 * 86_400_000;

const COLUMNAS_PLAN = "tier, status, current_period_end, last_payment_at, mp_preapproval_id, metadata, updated_at";

const PLAN = ["tier", "status", "current_period_end", "last_payment_at", "mp_preapproval_id"];

export async function leerPlan(admin, userId) {
  const { data, error } = await admin
    .from("users_premium").select(COLUMNAS_PLAN).eq("user_id", userId).maybeSingle();
  if (error) throw new Error(`leer users_premium: ${error.message}`);
  return data ?? null;
}

const sin = (objeto, ...claves) =>
  Object.fromEntries(Object.entries(objeto || {}).filter(([k]) => !claves.includes(k)));
const solo = (objeto, claves) =>
  Object.fromEntries(Object.entries(objeto || {}).filter(([k]) => claves.includes(k)));

// Escribe solo si la fila sigue como se leyó: entre medias pudo entrar un cobro
// del Hub. Si cambió, lanza; el 500 hace que MP reintente con la fila nueva.
export async function guardarPlan(admin, userId, fila, cambios) {
  if (!fila) {
    const { error } = await admin.from("users_premium").insert({ user_id: userId, ...cambios });
    if (error) throw new Error(`crear users_premium: ${error.message}`);
    return;
  }
  if (fila.vencida) { // el de encima ya no da acceso (ver planDeMp): este pasa a ser la fila
    cambios = { ...solo(fila, PLAN), metadata: fila.metadata, ...cambios };
  } else if (fila.encima) { // plan de MP debajo de otro (ver planDeMp): el de encima no se toca
    const { metadata = fila.metadata, ...plan } = cambios;
    const debajo = { ...solo(fila, PLAN), ...plan };
    cambios = { mp_preapproval_id: debajo.mp_preapproval_id, metadata: {
      ...sin(fila.encima.metadata, ...CLAVES_MP, "target_tier"), ...solo(metadata, CLAVES_MP),
      mp_debajo: { ...debajo, metadata: sin(metadata, ...CLAVES_MP) },
    } };
    fila = fila.encima;
  }
  const { data, error } = await admin.from("users_premium")
    .update(cambios).eq("user_id", userId).eq("updated_at", fila.updated_at).select("user_id");
  if (error) throw new Error(`actualizar users_premium: ${error.message}`);
  if (!data?.length) throw new Error("users_premium cambió mientras se procesaba el aviso");
}

// Plan del Hub o cortesía: no lo sostiene ninguna suscripción de MP.
const deOtraVia = (fila) => fila?.metadata?.provider === "wompi-hub" || fila?.metadata?.grant === "comp";

// ¿Esta suscripción de MP es la que da el plan actual?
export const sostienePlan = (fila, preapprovalId) =>
  !!fila && fila.tier !== "free" && !!fila.mp_preapproval_id
  && fila.mp_preapproval_id === String(preapprovalId) && !deOtraVia(fila);

// La fila sobre la que actúa un aviso de `id`. Con un plan de otra vía encima, el de
// MP que quedó debajo si el aviso es suyo; vencido el de encima, también cuando el de
// debajo sigue vivo, porque es el que tiene el cliente. Si no, la fila misma. Así la
// baja, las fechas y los pagos del Hub nunca se leen como de MP.
// `bajo`: para una suscripción anotada que no es la actual (compra abierta o retirada).
function planDeMp(fila, id, bajo = false) {
  if (!deOtraVia(fila)) return fila;
  const vencida = !planVivo(fila);
  const actual = fila.mp_preapproval_id;
  const debajo = actual && fila.metadata.mp_debajo?.mp_preapproval_id === actual ? fila.metadata.mp_debajo : null;
  const suya = !!id && actual === id;
  if (!bajo && !suya && !(vencida && planVivo(debajo))) return fila;
  return {
    tier: "free", status: "cancelled", current_period_end: null, last_payment_at: null, ...debajo,
    mp_preapproval_id: actual, metadata: { ...debajo?.metadata, ...solo(fila.metadata, CLAVES_MP) },
    ...(vencida ? { vencida, updated_at: fila.updated_at } : { encima: fila }),
  };
}
export const planAlDia = (fila) => (planVivo(fila) ? fila : planDeMp(fila, null));

// ¿Queda algo pagado, en la fila o debajo de ella?
const tieneAlgoPagado = (fila) => planVivo(fila) || planVivo(fila?.metadata?.mp_debajo)
  || planVivo(fila?.metadata?.hub_debajo && { ...fila.metadata.hub_debajo, metadata: { provider: "wompi-hub" } });

/**
 * ¿Hay una suscripción del Hub que pueda volver a cobrar? Desde aquí no se cancela.
 * Con `enPausa` cuenta también la pausada con días pagados: no está cancelada.
 */
export async function hubSigueVivo(admin, userId, fila, { enPausa = false } = {}) {
  if (fila?.metadata?.provider === "wompi-hub" && fila.status === "active" && planVivo(fila)
      && fila.metadata.grant !== "comp") return true;
  // Vencida, devuelta, debajo de un plan de Mercado Pago o junto a otra cancelada: lo
  // dicen los avisos guardados. Sin constancia de la baja, sigue viva.
  const { data, error } = await admin.rpc("hub_sigue_vivo", { p_user_id: userId, p_en_pausa: enPausa });
  if (error) throw new Error(`leer la suscripción del Hub: ${error.message}`);
  return data === true;
}

export const intentosDe = (m) => {
  const lista = m?.mp_intentos || [];
  const p = m?.mp_pendiente;
  return p?.id && !lista.some((i) => i.id === p.id) ? [...lista, p] : lista;
};
export const esperaPrimerPago = (intento) =>
  Date.now() - Date.parse(intento?.autorizado_en ?? "") < ESPERA_PRIMER_PAGO_MS;

/**
 * ¿Hay una suscripción de MP que pueda volver a cobrar? Según la fila, sin preguntar a
 * MP: ante la duda, sí. Un pago abierto que nunca se autorizó no cuenta.
 */
export function mpSigueVivo(fila) {
  const m = fila?.metadata || {};
  const actual = fila?.mp_preapproval_id;
  if (Object.values(m.mp_retiradas || {}).some((estado) => estado !== "cancelada")) return true;
  const intentos = intentosDe(m);
  if (intentos.some((i) => !i.cancelado && (i.autorizado_en || i.rechazado_en))) return true;
  if (!actual || m.mp_retiradas?.[actual] || intentos.some((i) => i.id === actual)) return false;
  const plan = m.provider !== "wompi-hub" ? fila
    : m.mp_debajo?.mp_preapproval_id === actual ? m.mp_debajo : null;
  if (!plan) return true;
  // Sin `baja` anotada, 'cancelled' es una baja de la versión anterior.
  return plan.status !== "pending" && plan.metadata?.baja !== "cancelacion"
    && !(plan.status === "cancelled" && !plan.metadata?.baja);
}

// Cambia (o quita, con intento = null) una compra abierta sin tocar las demás.
export function conIntento(m, id, intento) {
  const previo = m?.mp_pendiente?.id === id ? null : m?.mp_pendiente;
  const lista = [...intentosDe(m).filter((i) => i.id !== id), ...(intento ? [intento] : [])].slice(-20);
  const pendiente = lista.find(esperaPrimerPago) ?? (intento && !intento.rechazado_en ? intento : previo);
  return {
    ...sin(m, "mp_intentos", "mp_pendiente", ...(lista.length ? [] : ["target_tier"])),
    ...(lista.length ? { mp_intentos: lista } : {}),
    ...(pendiente ? { mp_pendiente: pendiente } : {}),
  };
}

// Otra suscripción va a ocupar mp_preapproval_id: la anterior no se olvida, o
// seguiría cobrando sin que nadie pueda cancelarla.
export function conRetirada(m, anterior, nueva, estado) {
  if (!anterior || anterior === nueva || m?.mp_retiradas?.[anterior] === "cancelada"
      || intentosDe(m).some((i) => i.id === anterior)) return { ...m };
  const deBaja = estado === "anterior" && m?.baja === "cancelacion" && m.provider !== "wompi-hub";
  return { ...m, mp_retiradas: { ...m?.mp_retiradas, [anterior]: deBaja ? "cancelada" : estado } };
}

// Con un plan vivo de otra suscripción, ¿este pago es una compra que lo reemplaza?
// true, false o null si no hay cómo saberlo.
async function esCompraNueva(fila, id, cobro, consultar) {
  const m = fila.metadata || {};
  if (m.mp_retiradas?.[id]) return m.mp_retiradas[id] === "desconocida" ? null : false;
  if (intentosDe(m).some((i) => i.id === id)) return !(m.mp_desde && cobro < new Date(m.mp_desde));
  if (deOtraVia(fila)) return null;
  if (!fila.mp_preapproval_id) return true;
  // La versión anterior perdía el id de una de las dos: se decide con lo que diga MP.
  if (!consultar) return null;
  const [esta, actual] = await Promise.all([consultar(id), consultar(fila.mp_preapproval_id)]);
  if (actual.status === "pending") return true; // la anotada es un pago que nunca se autorizó
  if (!esta.date_created || !actual.date_created) return null;
  return new Date(esta.date_created) > new Date(actual.date_created);
}

/**
 * Aplica un pago APROBADO: única vía por la que MP da o alarga un plan.
 * Un pago repetido, devuelto o más viejo que el último no cambia nada. El de una
 * suscripción que ya no sostiene el plan tampoco: solo la deja anotada.
 * `consultar(id)` lee una suscripción en MP.
 */
async function aplicarPagoAprobado(admin, userId, real, { fecha, tier, preapprovalId, paymentId, consultar }) {
  const id = preapprovalId ? String(preapprovalId) : null;
  const cobro = new Date(fecha);
  const intentos = intentosDe(real?.metadata);
  // La versión anterior ponía el id del pago abierto sobre el plan vivo.
  const intentoAntiguo = !intentos.length && !!real?.metadata?.target_tier && real.mp_preapproval_id === id;
  const intento = !!id && (intentoAntiguo || intentos.some((i) => i.id === id));
  const anotada = intento || !["desconocida", undefined].includes(real?.metadata?.mp_retiradas?.[id]);
  // Con un plan del Hub en la fila, todo ocurre en lo de MP que hay debajo. Una compra sí
  // reemplaza una cortesía.
  const fila = intento && planVivo(real) && real.metadata?.grant === "comp" ? real : planDeMp(real, id, anotada && real?.metadata?.provider === "wompi-hub");
  const m = fila?.metadata || {};

  const mismoId = (otro) => !!paymentId && String(otro) === String(paymentId);
  if (m.mp_devueltos?.some((d) => mismoId(d.id))) return "devuelto";
  if (mismoId(m.payment_id) && m.mp_status === "approved") return "repetido";
  const atrasado = !intento && !!fila?.last_payment_at && cobro <= new Date(fila.last_payment_at);
  if (atrasado && (id ? anotada || fila.mp_preapproval_id === id : !deOtraVia(fila))) return "repetido";

  if (!id && tieneAlgoPagado(fila)) {
    await anotarSinOrigen(admin, userId, fila, { id: paymentId, fecha: cobro.toISOString(), estado: "approved" });
    return "sin_origen";
  }

  const mismaSuscripcion = !id || fila?.mp_preapproval_id === id;
  if (atrasado || (!mismaSuscripcion && planVivo(fila))) {
    const compra = atrasado ? null : await esCompraNueva(fila, id, cobro, consultar);
    if (compra === null) {
      // No consta de dónde sale: el plan no cambia, pero se ve y se puede cancelar.
      await anotarSinOrigen(admin, userId, fila, { id: paymentId, sub: id, fecha: cobro.toISOString(), estado: "approved" });
      return "no_sostiene";
    }
    if (!compra) {
      console.error("[mp-webhook] cobro de una suscripción que no sostiene el plan; revisar si se devuelve:", { user_id: userId, preapproval_id: id, payment_id: paymentId });
      // El de una suscripción ya reemplazada pagó un plan: queda debajo, por si el de
      // encima se devuelve, y sobre lo que ya hubiera si es posterior.
      const previo = planVivo(m.mp_debajo) ? m.mp_debajo : null;
      const pagado = { tier, status: "cancelled", current_period_end: finPeriodoPagado(cobro).toISOString(), last_payment_at: cobro.toISOString(),
        mp_preapproval_id: id, metadata: { provider: "mercadopago", mp_status: "approved", payment_id: paymentId, baja: "cancelacion", ...(previo ? { mp_debajo: previo } : {}) } };
      const guarda = !deOtraVia(fila) && planVivo(pagado) && !(previo && cobro <= new Date(previo.last_payment_at));
      await guardarPlan(admin, userId, fila, { metadata: {
        ...conIntento(m, id, null), mp_retiradas: { ...m.mp_retiradas, [id]: "falta" },
        ...(anotada ? {} : { mp_sin_origen: [...(m.mp_sin_origen || []), { id: String(paymentId), sub: id, fecha: cobro.toISOString(), estado: "approved" }].slice(-20) }),
        ...(guarda ? { mp_debajo: pagado } : {}),
      } });
      return "no_sostiene";
    }
  }

  // El último pago puede avisarse después de la baja: alarga lo pagado, pero no la
  // deshace. A una pausa la levanta solo un pago posterior.
  const abierta = id ? intentos.find((i) => i.id === id) : null;
  const bajaPrevia = abierta?.cancelado ? { baja: "cancelacion" }
    : abierta?.pausado_en && cobro <= new Date(abierta.pausado_en) ? { baja: "pausa", baja_en: abierta.pausado_en } : null;
  const sigueDeBaja = !!bajaPrevia || (!!id && mismaSuscripcion && !intento && ["cancelled", "past_due"].includes(fila?.status)
    && (m.baja === "cancelacion" || m.mp_retiradas?.[id] === "cancelada"
      || (m.baja === "pausa" && cobro <= new Date(m.baja_en))));

  let fin = finPeriodoPagado(cobro);
  if (planVivo(fila) && !deOtraVia(fila) && fila.current_period_end) { // lo del Hub sigue debajo, con su fecha
    const pagado = new Date(finPagado(fila).getTime() - 1000);
    if (pagado > fin) fin = pagado; // no se pierden días ya pagados
  }

  // Una compra nueva retira todas las demás; se cancelan en cancelarRetiradas.
  const cambia = intento || !mismaSuscripcion;
  const compra = intento || (cambia && planVivo(fila));
  const mp = id ? conIntento(conRetirada(m, fila?.mp_preapproval_id, id, compra ? "falta" : "anterior"), id, null) : { ...m };
  if (cambia && mp.mp_retiradas) {
    mp.mp_retiradas = Object.fromEntries(Object.entries(mp.mp_retiradas)
      .filter(([k, estado]) => k !== id || estado === "falta") // la que cobra y había que cancelar, se cancela igual
      .map(([k, estado]) => [k, compra && estado !== "cancelada" ? "falta" : estado]));
  }

  // Lo que ya estaba pagado queda debajo, por si este cobro se devuelve. Al comprar,
  // la suscripción anterior se cancela: su plan vale solo hasta su fecha.
  let debajo = cambia && planVivo(fila) && !deOtraVia(fila)
    ? { ...solo(fila, PLAN), metadata: sin(m, ...CLAVES_MP, "mp_debajo", "hub_debajo", "target_tier") }
    : planVivo(m.mp_debajo) ? m.mp_debajo : null;
  if (debajo && compra) debajo = { ...debajo, status: "cancelled", metadata: { ...debajo.metadata, baja: "cancelacion" } };

  await guardarPlan(admin, userId, fila, {
    ...(tier ? { tier } : {}),
    status: sigueDeBaja ? "cancelled" : "active",
    last_payment_at: cobro.toISOString(),
    current_period_end: fin.toISOString(),
    ...(id ? { mp_preapproval_id: id } : {}),
    metadata: {
      // Fuera lo que describía otro plan: el Hub, una cortesía o el intento.
      ...sin(mp, "provider", "grant", "source", "hub_evento_id", "hub_periodo", "hub_suscripcion_id", "hub_fecha",
        "hub_refund_evento_id", "motivo_reembolso", "reembolsado_en", "plan_nombre", "monto_cop", "mp_debajo",
        "target_tier", "payment_id", ...(sigueDeBaja && !bajaPrevia ? [] : ["baja", "baja_en"])),
      provider: "mercadopago", last_event: "payment", mp_status: "approved",
      ...(paymentId ? { payment_id: paymentId } : {}),
      ...(sigueDeBaja ? bajaPrevia || { baja: m.baja || "cancelacion" } : {}),
      ...(debajo ? { mp_debajo: debajo } : {}),
      ...(cambia ? { mp_desde: cobro.toISOString() } : {}),
      // Sin fecha de compra vale la del pago anterior, y se fija aquí.
      ...(!cambia && !m.mp_desde && planVivo(fila) && fila.last_payment_at
        ? { mp_desde: new Date(fila.last_payment_at).toISOString() } : {}),
    },
  });
  return "aplicado";
}

// Un cobro sin suscripción, o de una que no estaba anotada (`sub`): no toca lo que el
// cliente tiene. La suscripción queda como 'desconocida' para poder cancelarla.
async function anotarSinOrigen(admin, userId, fila, cobro) {
  const m = fila.metadata || {};
  const previos = m.mp_sin_origen || [];
  const nota = { ...cobro, id: String(cobro.id) };
  if (previos.some((c) => c.id === nota.id && c.estado === nota.estado)) return;
  console.error("[mp-webhook] cobro sin origen conocido; el plan no cambia, revisar a mano:", { user_id: userId, payment_id: nota.id, preapproval_id: nota.sub, estado: nota.estado });
  await guardarPlan(admin, userId, fila, { metadata: { ...m, mp_sin_origen: [...previos, nota].slice(-20),
    ...(nota.sub ? { mp_retiradas: { ...m.mp_retiradas, [nota.sub]: "desconocida" } } : {}) } });
}

// Por id, o por fecha si el pago se conoció por el resumen de la suscripción.
const esElPagoDe = (plan, payment) => (plan.metadata?.payment_id != null
  ? String(plan.metadata.payment_id) === String(payment.id)
  : !!payment.date_approved && !!plan.last_payment_at
    && Math.abs(new Date(payment.date_approved) - new Date(plan.last_payment_at)) < 86_400_000);

// Quita de lo guardado debajo el plan cuyo pago se devolvió: ya no hay qué restaurar.
function sinDevuelto(m, id, payment) {
  const d = m.mp_debajo;
  if (!d) return m;
  if ((!id || d.mp_preapproval_id === id) && esElPagoDe(d, payment)) {
    return { ...sin(m, "mp_debajo"), ...(d.metadata?.mp_debajo ? { mp_debajo: d.metadata.mp_debajo } : {}) };
  }
  const interior = sinDevuelto(d.metadata || {}, id, payment);
  return interior === d.metadata || !d.metadata ? m : { ...m, mp_debajo: { ...d, metadata: interior } };
}

/** Pago no aprobado: mora o devolución, solo si es del plan actual. */
async function aplicarPagoFallido(admin, userId, real, { payment, preapprovalId, tier, consultar }) {
  if (!real) return;
  const id = preapprovalId ? String(preapprovalId) : null;
  const devuelto = ["refunded", "charged_back"].includes(payment.status);
  let intento = intentosDe(real.metadata).find((i) => i.id === id);

  // La devolución llegó antes que la aprobación: primero cuenta la compra (y retira la
  // suscripción anterior) y después se devuelve, como si hubieran llegado en orden.
  if (devuelto && intento && !real.metadata.mp_devueltos?.some((d) => String(d.id) === String(payment.id))) {
    await aplicarPagoAprobado(admin, userId, real, {
      fecha: payment.date_approved || payment.date_created || new Date().toISOString(),
      tier: tier ?? intento.tier, preapprovalId, paymentId: payment.id, consultar,
    });
    real = await leerPlan(admin, userId);
    intento = undefined;
  }

  // Todavía puede aprobarse: ni mora ni otra compra mientras tanto.
  if (["pending", "in_process", "authorized"].includes(payment.status)) {
    if (intento && !intento.autorizado_en && !intento.cancelado) {
      await guardarPlan(admin, userId, real, { metadata: conIntento(real.metadata, id, { ...sin(intento, "rechazado_en"), autorizado_en: new Date().toISOString() }) });
    }
    return;
  }

  const fila = intento ? real : planDeMp(real, id);
  const original = fila.metadata || {};
  let m = original;
  // Un cobro devuelto se anota siempre, sostenga o no el plan.
  if (devuelto && !m.mp_devueltos?.some((d) => String(d.id) === String(payment.id))) {
    m = { ...m, mp_devueltos: [...(m.mp_devueltos || []),
      { id: String(payment.id), sub: id, fecha: payment.date_approved || payment.date_created || new Date().toISOString() }].slice(-20) };
  }
  if (devuelto) m = sinDevuelto(m, id, payment);
  const anotar = async () => { if (m !== original) await guardarPlan(admin, userId, fila, { metadata: m }); };

  if (!sostienePlan(fila, id ?? fila.mp_preapproval_id)) {
    // Primer pago de una compra nueva rechazado: deja de esperarse y se puede
    // reintentar. La compra sigue anotada: MP puede volver a cobrarla.
    if (intento && !intento.rechazado_en && ["rejected", "cancelled"].includes(payment.status)) {
      m = conIntento(m, id, { ...sin(intento, "autorizado_en"), rechazado_en: new Date().toISOString() });
    }
    return anotar();
  }

  const mismoPago = esElPagoDe(fila, payment);
  // Sin saber de qué suscripción es, solo cuenta si es justo el pago anotado.
  if (!id && !(mismoPago && m.payment_id != null)) {
    return anotarSinOrigen(admin, userId, { ...fila, metadata: m }, { id: payment.id, fecha: payment.date_created || new Date().toISOString(), estado: payment.status });
  }
  const fecha = new Date(payment.date_created || Date.now());
  if (!mismoPago && fila.last_payment_at && fecha < new Date(fila.last_payment_at)) return anotar(); // ya superado
  // De baja o en pausa conserva lo pagado, salvo que se devuelva ese mismo pago.
  if (fila.status !== "active" && !mismoPago) return anotar();

  await guardarPlan(admin, userId, fila, {
    status: "past_due",
    metadata: { ...m, last_event: "payment", mp_status: payment.status, mp_pago_fallido: payment.id },
  });
}

/** Autorización, pausa o baja de una suscripción de MP. Nunca crea ni alarga fechas. */
export async function aplicarPreapproval(admin, userId, tier, pa) {
  const id = String(pa.id);
  const estado = mapStatus(pa.status);
  const pausada = estado === "past_due"; // así llama mapStatus a 'paused'
  const leer = async () => {
    const real = await leerPlan(admin, userId);
    const intento = intentosDe(real?.metadata).find((i) => i.id === id);
    return { real, intento, fila: intento && planVivo(real) ? real : planDeMp(real, id) };
  };
  let { real, fila, intento } = await leer();

  // MP resume aquí lo que ya cobró. Si hay un cobro más nuevo que el que tenemos
  // (su aviso se perdió o aún no llega), cuenta como lo que es: un pago aprobado.
  const ultimoCobro = pa.summarized?.last_charged_date;
  const devuelto = fila?.metadata?.mp_devueltos?.some((d) =>
    (!d.sub || d.sub === id) && new Date(ultimoCobro) - new Date(d.fecha) < MISMO_COBRO_MS);
  if (ultimoCobro && !devuelto && Number(pa.summarized?.charged_quantity ?? 1) > 0
      && (!fila || fila.mp_preapproval_id === id || intento)
      && fila?.metadata?.grant !== "comp"
      && (intento || fila?.status !== "past_due") // en mora no basta el resumen: que llegue el pago
      && (intento || !fila?.last_payment_at || new Date(ultimoCobro) > new Date(fila.last_payment_at))) {
    await aplicarPagoAprobado(admin, userId, real, { fecha: ultimoCobro, tier, preapprovalId: id });
    ({ real, fila, intento } = await leer());
  }

  const m = fila?.metadata || {};
  const base = { ...m, mp_preapproval_status: pa.status };

  if (sostienePlan(fila, id)) {
    if (estado === "active") {
      // Vuelve de una pausa con días pagados. Vencida, espera un pago; de baja o
      // en mora, no cambia.
      if (fila.status === "cancelled" && m.baja === "pausa" && planVivo(fila)) {
        await guardarPlan(admin, userId, fila, { status: "active", metadata: sin(base, "baja", "baja_en") });
      }
      return;
    }
    if (!pausada && estado !== "cancelled") return;
    if (fila.status === "past_due") {
      // Sin acceso en ambos casos. De baja además deja de figurar con ese plan,
      // para que pueda comprarlo otra vez.
      if (!pausada) await guardarPlan(admin, userId, fila, { tier: "free", status: "cancelled", metadata: { ...base, baja: "cancelacion" } });
      return;
    }
    if (fila.status !== "active" && !(fila.status === "cancelled" && !pausada && m.baja !== "cancelacion")) return;
    // Un checkout abandonado que la versión anterior anotó encima del plan vivo:
    // MP nunca le cobró, así que no es lo que sostiene el plan.
    if (pa.summarized && !pa.summarized.last_charged_date && Number(pa.summarized.charged_quantity ?? 0) === 0 && m.target_tier) return;

    const fin = fila.current_period_end ?? (fila.last_payment_at ? finPeriodoPagado(fila.last_payment_at).toISOString() : null);
    await guardarPlan(admin, userId, fila, {
      status: "cancelled",
      current_period_end: fin,
      metadata: { ...base, baja: pausada ? "pausa" : "cancelacion", baja_en: new Date().toISOString() },
    });
    return;
  }

  // De la suscripción que hay debajo de otra vía no se guardó el plan: solo se anota
  // que ya no cobra.
  if (!intento && fila !== real && fila.mp_preapproval_id === id) {
    if (estado === "cancelled" && m.mp_retiradas?.[id] !== "cancelada") {
      await guardarPlan(admin, userId, real, { metadata: { ...real.metadata, mp_retiradas: { ...m.mp_retiradas, [id]: "cancelada" } } });
    }
    return;
  }

  // No sostiene el plan: una compra a medias, o una suscripción vieja o ajena.
  if (fila?.encima || (fila && !intento && (planVivo(fila) || fila.mp_preapproval_id !== id))) return;

  if (estado === "active") {
    // Autorizó y falta el primer pago: el acceso llega con él, no antes.
    const ahora = new Date().toISOString();
    const autorizado = conIntento(base, id, {
      ...sin(intento, "pausado_en"), id, tier, creado_en: intento?.creado_en ?? ahora,
      ...(intento?.rechazado_en ? {} : { autorizado_en: intento?.autorizado_en ?? ahora }),
    });
    await guardarPlan(admin, userId, fila, planVivo(fila)
      ? { metadata: autorizado }
      : { tier: "free", status: "pending", mp_preapproval_id: id, mp_payer_email: pa.payer_email || null, metadata: conRetirada(autorizado, fila?.mp_preapproval_id, id, "anterior") });
  } else if (estado === "cancelled" || pausada) {
    if (!fila) return;
    await guardarPlan(admin, userId, fila, {
      ...(!planVivo(fila) && fila.status === "pending" && fila.mp_preapproval_id === id ? { status: "cancelled" } : {}),
      metadata: conIntento(pausada ? base : sin(base, "target_tier"), id, intento
        ? { ...sin(intento, "autorizado_en"), rechazado_en: new Date().toISOString(), ...(pausada ? { pausado_en: new Date().toISOString() } : { cancelado: true }) } : null),
    });
  } else if (!fila) {
    await guardarPlan(admin, userId, null, { tier: "free", status: "pending", mp_preapproval_id: id, mp_payer_email: pa.payer_email || null, metadata: base });
  }
}

/**
 * Cancela en MP las suscripciones que otra compra reemplazó. Las que no se pueden
 * siguen anotadas como 'falta' y lanza: el 500 hace que MP repita el aviso.
 */
async function cancelarRetiradas(admin, userId, token) {
  const fila = await leerPlan(admin, userId);
  const retiradas = fila?.metadata?.mp_retiradas || {};
  const faltan = Object.keys(retiradas).filter((id) => retiradas[id] === "falta");
  if (!faltan.length) return;

  const fallos = [];
  let m = fila.metadata;
  const resultados = await Promise.all(faltan.map((id) => cancelarPreapproval(id, token).catch((error) => ({ error }))));
  resultados.forEach(({ estado, pa, existia, error }, i) => {
    const id = faltan[i];
    if (error) return fallos.push(`${id} (${error.message})`);
    if (existia === false) console.warn("[mp-webhook] MP no conoce la suscripción a cancelar:", id);
    if (estado === "cancelada") m = { ...m, mp_retiradas: { ...m.mp_retiradas, [id]: "cancelada" } };
    // Nunca se autorizó: vuelve a ser una compra abierta.
    else m = { ...m, mp_retiradas: sin(m.mp_retiradas, id), mp_intentos: [...intentosDe(m), { id, tier: parseExternalReference(pa.external_reference).tier }] };
  });
  if (m !== fila.metadata) await guardarPlan(admin, userId, fila, { metadata: m });
  if (fallos.length) throw new Error(`suscripciones de MP sin cancelar: ${fallos.join(", ")}`);
}

// Parsea el external_reference que w-planner codifica en MP.
//
// Formatos soportados (backward-compatible):
//   2 segmentos (preapprovals antiguas): "userId:tier"
//   3 segmentos (nuevo formato):         "userId:tier:refCode"
//     → refCode puede ser vacío ("userId:tier:") si no hubo atribución.
//
// Devuelve { userId, tier, referralCode } donde referralCode es null si:
//   - formato de 2 segmentos (preapproval antigua)
//   - tercer segmento presente pero vacío
//
// Devuelve { userId: null, tier: null, referralCode: null } si el formato
// no es parseable (menos de 2 segmentos o más de 3).
export function parseExternalReference(ref) {
  if (!ref) return { userId: null, tier: null, referralCode: null };
  const parts = String(ref).split(":");
  if (parts.length === 2) {
    // Formato antiguo: backward-compatible, sin referral.
    return { userId: parts[0], tier: parts[1], referralCode: null };
  }
  if (parts.length === 3) {
    const referralCode = parts[2].trim() || null;
    return { userId: parts[0], tier: parts[1], referralCode };
  }
  // Más de 3 segmentos o 0-1: formato no reconocido.
  return { userId: null, tier: null, referralCode: null };
}

// ── Helpers de normalización de montos (exportados para testabilidad) ─────────

/**
 * Convierte los montos crudos de MP a enteros redondeados y calcula el neto.
 * Retorna null si alguna condición hace inviable notificar al hub:
 *   - monto bruto <= 0 (guard M-2)
 *   - monto neto <= 0 (fee mayor al bruto — caso extremo)
 *
 * @param {number|null|undefined} transactionAmount  payment.transaction_amount de MP
 * @param {Array<{amount:number}>|null|undefined} feeDetails  payment.fee_details de MP
 * @returns {{ montoBase: number, feeMp: number, montoNeto: number } | null}
 */
export function calcularMontosHub(transactionAmount, feeDetails) {
  const montoBase = Math.round(transactionAmount ?? 0);
  if (!(montoBase > 0)) return null; // M-2

  const feeMp = Math.round(
    feeDetails ? feeDetails.reduce((sum, f) => sum + (f.amount || 0), 0) : 0,
  );

  const montoNeto = montoBase - feeMp;
  if (montoNeto <= 0) return null; // neto negativo o cero

  return { montoBase, feeMp, montoNeto };
}

/**
 * Valida que un email tenga formato mínimo aceptable para el Hub.
 *
 * No implementa RFC 5321 completo — eso lo hace zod en el Hub. El objetivo
 * es descartar en w-planner los casos que el Hub rechaza con 422 de todas
 * formas (vacío, sin @, sin dominio con punto), evitando ciclos de outbox
 * innecesarios. La regex /.+@.+\..+/ exige: algo antes del @, algo entre
 * @ y el punto, y algo después del punto.
 *
 * @param {unknown} email
 * @returns {boolean}
 */
export function esEmailValidoParaHub(email) {
  if (!email || typeof email !== "string") return false;
  return /.+@.+\..+/.test(email);
}

export default async function handler(req, res) {
  applyCors(req, res);
  if (req.method === "OPTIONS") return res.status(200).end();
  // MP envía GET para verificar URL y POST para eventos reales.
  if (req.method === "GET") return res.status(200).json({ ok: true, info: "MP webhook OK" });
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  const mpToken = process.env.MP_ACCESS_TOKEN;
  if (!mpToken) return res.status(503).json({ error: "MP_ACCESS_TOKEN no esta configurado" });

  const admin = createAdminClient();
  if (!admin) {
    return res.status(503).json({ error: "Supabase no esta configurado" });
  }

  // El body de MP puede llegar como query params (?type=...&data.id=...) o
  // como JSON body. Soportamos ambos.
  const type = req.body?.type || req.query?.type;
  const dataId = req.body?.data?.id || req.query?.["data.id"] || req.body?.id;

  if (!type || !dataId) {
    // MP usa "ping" para test; no truenes con 4xx.
    return res.status(200).json({ ok: true, info: "missing type or id" });
  }

  // #4 — Sanitizar dataId antes de concatenarlo a URLs de MP.
  // Solo se permiten caracteres alfanuméricos, guion y guion bajo.
  // Un dataId con barras, puntos dobles u otros caracteres de escape
  // podría redirigir el fetch a una ruta distinta de la API de MP.
  // Respondemos 200 (no 4xx) para que MP no reintente indefinidamente.
  if (!/^[A-Za-z0-9_-]+$/.test(String(dataId))) {
    console.warn("[mp-webhook] dataId con caracteres inválidos, descartado:", dataId);
    return res.status(200).json({ ok: true, info: "invalid id format" });
  }

  // ── Verificación de firma (H-001 / H-013 fail-closed) ──
  // Exigimos firma HMAC válida para procesar cualquier evento. Dos rechazos:
  //   - firma inválida/ausente → 401.
  //   - MP_WEBHOOK_SECRET no configurado → 503 (fail-closed): NO concedemos
  //     premium sin poder verificar el origen. Solo se permite procesar sin
  //     secreto si ALLOW_MP_WEBHOOK_WITHOUT_SECRET=true (exclusivo para dev/test).
  const sigOk = verifyMpSignature(req, dataId);
  if (sigOk === false) {
    console.warn("[mp-webhook] firma inválida o ausente; evento rechazado");
    return res.status(401).json({ error: "invalid signature" });
  }
  if (sigOk === null) {
    if (process.env.ALLOW_MP_WEBHOOK_WITHOUT_SECRET === "true") {
      console.warn("[mp-webhook] DEV: MP_WEBHOOK_SECRET ausente y ALLOW_MP_WEBHOOK_WITHOUT_SECRET=true; firma NO verificada.");
    } else {
      console.error("[mp-webhook] CRÍTICO: MP_WEBHOOK_SECRET no configurado; evento rechazado (fail-closed). Configura el secreto en MP + Vercel.");
      return res.status(503).json({ error: "webhook signature secret not configured" });
    }
  }

  // ── Idempotencia con status (#1 — envenenamiento de idempotencia) ──
  // MP reintenta notificaciones ante cualquier respuesta que no sea 200.
  //
  // Problema anterior: el insert ocurría ANTES del procesamiento. Si el
  // procesamiento fallaba con 500, el reintento de MP chocaba contra el UNIQUE
  // (23505) y se devolvía "duplicate" → el pago nunca se procesaba.
  //
  // Solución: columna `status` en mp_webhook_events ('processing'|'processed').
  //   1. Insert con status='processing' (el evento quedó en vuelo).
  //   2. Si 23505: leer el status de la fila existente.
  //      - 'processed' → verdadero duplicado; 200 "duplicate ignored".
  //      - 'processing' → reintento legítimo de un intento anterior fallido;
  //        continuar procesando (NO devolver "duplicate").
  //   3. Al completar TODAS las escrituras críticas con éxito → marcar 'processed'.
  //   4. 42P01 (tabla ausente) → fail-open sin romper, igual que antes.
  //
  // Usa x-request-id (único por notificación) con fallback a "<type>:<dataId>".
  const eventId = String(req.headers["x-request-id"] || `${type}:${dataId}`);
  let dedupeTableExists = true; // asumimos que existe; 42P01 cambia esto
  try {
    const { error: dedupeErr } = await admin
      .from("mp_webhook_events")
      .insert({ event_id: eventId, event_type: type, data_id: String(dataId), status: "processing" });
    if (dedupeErr) {
      if (dedupeErr.code === "23505") {
        // Conflicto de clave única: puede ser duplicado real o reintento legítimo.
        // Leer el status de la fila existente para distinguir.
        const { data: existing, error: readErr } = await admin
          .from("mp_webhook_events")
          .select("status")
          .eq("event_id", eventId)
          .maybeSingle();
        if (readErr) {
          // No pudimos leer el status; asumir verdadero duplicado (safe default).
          console.warn("[mp-webhook] no se pudo leer status del evento duplicado:", readErr.message);
          return res.status(200).json({ ok: true, info: "duplicate event ignored (read error)" });
        }
        if (existing?.status === "processed") {
          // Verdadero duplicado: ya fue procesado exitosamente antes.
          return res.status(200).json({ ok: true, info: "duplicate event ignored" });
        }
        // status === 'processing' (o null por race condition): es un reintento
        // legítimo de un intento que no completó. Continuamos procesando.
        console.warn("[mp-webhook] evento en status 'processing'; reintento legítimo, continuando. event_id:", eventId);
      } else if (dedupeErr.code === "42P01") {
        // Tabla ausente (migración 040 no aplicada): fail-open, no bloqueamos el cobro.
        dedupeTableExists = false;
        console.warn("[mp-webhook] mp_webhook_events no existe (migración 040 pendiente); dedupe omitido.");
      } else {
        // Error inesperado: loguear pero continuar (fail-open).
        console.warn("[mp-webhook] dedupe insert falló:", dedupeErr.message);
      }
    }
  } catch (dedupeEx) {
    console.warn("[mp-webhook] dedupe excepción:", dedupeEx?.message);
  }

  // Helper para marcar el evento como procesado al final del flujo.
  // Solo actúa si la tabla existe y el insert/read no indicó saltar.
  const markProcessed = async () => {
    if (!dedupeTableExists) return;
    try {
      const { error: markErr } = await admin
        .from("mp_webhook_events")
        .update({ status: "processed" })
        .eq("event_id", eventId);
      if (markErr) console.warn("[mp-webhook] no se pudo marcar evento como processed:", markErr.message);
    } catch (markEx) {
      console.warn("[mp-webhook] excepción al marcar processed:", markEx?.message);
    }
  };

  try {
    if (type === "subscription_preapproval" || type === "preapproval") {
      const pa = await fetchPreapproval(dataId, mpToken);
      // referralCode del preapproval ya no se usa: la notificación al hub se
      // difirió al evento subscription_authorized_payment (ver comentario abajo).
      const { userId, tier } = parseExternalReference(pa.external_reference);
      if (!userId) {
        console.warn("[mp-webhook] preapproval sin external_reference parseable:", pa.external_reference);
        // Evento no procesable: marcamos 'processed' para no quedar en 'processing'.
        await markProcessed();
        return res.status(200).json({ ok: true, info: "no external_reference" });
      }
      const status = mapStatus(pa.status);

      // Si falla, lanza: 500 para que MP reintente, sin marcar 'processed'.
      await aplicarPreapproval(admin, userId, tier, pa);
      await cancelarRetiradas(admin, userId, mpToken);

      // NO se notifica al hub aquí. El preapproval es la "autorización" del usuario
      // para el cobro, no un pago efectivo. Notificar aquí y también en
      // subscription_authorized_payment generaba comisión doble porque ambos eventos
      // usaban IDs distintos (pa_<preapprovalId> vs <payment.id>) que el UNIQUE del
      // hub no deduplica. La primera comisión se registra al llegar el evento
      // subscription_authorized_payment (primer cargo real confirmado por MP).

      await markProcessed();
      return res.status(200).json({ ok: true, processed: "preapproval", user: userId, new_status: status });
    }

    if (type === "subscription_authorized_payment" || type === "payment") {
      const payment = type === "payment"
        ? await fetchPayment(dataId, mpToken)
        : await fetchPagoDeFactura(dataId, mpToken);
      if (!payment) {
        await markProcessed();
        return res.status(200).json({ ok: true, info: "invoice without payment yet" });
      }
      // El payment puede venir asociado a un preapproval via payment.metadata.preapproval_id
      // o payment.preapproval_id según versión de la API; el aviso `payment` lo trae en
      // point_of_interaction.transaction_data.subscription_id.
      const preapprovalId = payment?.preapproval_id || payment?.metadata?.preapproval_id
        || payment?.point_of_interaction?.transaction_data?.subscription_id;
      const externalRef = payment?.external_reference;
      let userId = null;
      let tier = null;
      let referralCode = null;

      if (externalRef) {
        ({ userId, tier, referralCode } = parseExternalReference(externalRef));
      }

      // Para subscription_authorized_payment (cobro recurrente), MP frecuentemente
      // NO incluye external_reference en el payment. Hay que fetchear el preapproval
      // para obtenerlo. Este es el extra API call identificado por infra-scalability.
      let resolvedPa = null;
      if (preapprovalId && (!userId || !referralCode)) {
        resolvedPa = await fetchPreapproval(preapprovalId, mpToken);
        const parsed = parseExternalReference(resolvedPa.external_reference);
        if (!userId) userId = parsed.userId;
        if (!tier)   tier   = parsed.tier;
        // referralCode del preapproval solo se usa si el payment no traía ref propio
        if (!referralCode) referralCode = parsed.referralCode;
      }

      if (!userId) {
        console.warn("[mp-webhook] payment sin user resoluble:", dataId);
        // Evento no procesable (sin userId): marcamos 'processed' para que no
        // quede en 'processing' indefinidamente; no hay escritura crítica que
        // proteger y MP no puede hacer nada útil con un reintento.
        await markProcessed();
        return res.status(200).json({ ok: true, info: "no user resolvable" });
      }

      // Si algo falla, lanza: 500 para que MP reintente, sin marcar 'processed'.
      const fila = await leerPlan(admin, userId);
      if (payment.status === "approved") {
        await aplicarPagoAprobado(admin, userId, fila, {
          fecha: payment.date_approved || payment.date_created || new Date().toISOString(),
          tier, preapprovalId, paymentId: payment.id,
          consultar: (id) => fetchPreapproval(id, mpToken),
        });
      } else {
        await aplicarPagoFallido(admin, userId, fila, { payment, preapprovalId, tier, consultar: (id) => fetchPreapproval(id, mpToken) });
      }

      // ── Notificación al hub (cobro recurrente) — H-048 outbox ───────────
      // Flujo de durabilidad de dos pasos:
      //   1. Encolar en hub_outbox (persistencia ANTES de llamar al hub).
      //   2. Intentar envío inmediato best-effort; actualizar el estado del registro.
      //
      // El hub deduplica por mp_payment_id (UNIQUE), por lo que reintentar es
      // idempotente. Si el hub está caído ahora, el cron drena los pendientes con
      // backoff exponencial. El cobro (users_premium) ya fue confirmado arriba;
      // este bloque NUNCA bloquea el return 200 a MP.
      if (payment.status === "approved") {
        // calcularMontosHub aplica Math.round (Hub exige int), el guard M-2 de Jefer
        // (monto bruto <= 0) y el guard de neto <= 0. Retorna null si no se debe encolar.
        const montos = calcularMontosHub(payment.transaction_amount, payment.fee_details);

        if (!montos) {
          // M-2 o neto <= 0: no encolar. calcularMontosHub no distingue cuál caso
          // activó el null, así que logueamos el valor bruto para diagnóstico.
          const bruto = Math.round(payment.transaction_amount ?? 0);
          console.warn(
            "[mp-webhook] hub no notificado: monto bruto o neto inválido (bruto:", bruto, "). payment_id:", payment.id,
          );
        } else {
          const { montoBase, feeMp, montoNeto } = montos;

          // Nombre del plan: si tenemos tier del external_reference lo usamos;
          // si no (preapproval muy antigua sin 3 segmentos), caemos a genérico.
          const planLabel = tier
            ? `Productivity Plus · ${tier}`
            : "Productivity Plus";

          const payerEmail =
            payment.payer?.email ||
            resolvedPa?.payer_email ||
            "";

          // Guard de email inválido: el Hub valida cliente_email con zod (formato email);
          // cadena vacía, sin @, o sin dominio con punto causan 422. Sin email válido
          // tampoco hay afiliado asignable. esEmailValidoParaHub aplica regex mínima
          // para descartar casos evidentes antes de encolar y desperdiciar reintentos.
          if (!esEmailValidoParaHub(payerEmail)) {
            console.warn("[mp-webhook] hub no notificado: pago sin email de cliente válido. payment_id:", payment.id, "email:", payerEmail);
          } else {
            const mpPaymentId = String(payment.id);
            const hubPayload = {
              mp_payment_id:   mpPaymentId,
              cliente_email:   payerEmail.toLowerCase(),
              cliente_nombre:  payment.payer?.first_name
                ? `${payment.payer.first_name} ${payment.payer.last_name || ""}`.trim()
                : undefined,
              plan_o_producto: planLabel,
              monto_bruto_cop: montoBase,
              fee_mp_cop:      feeMp,
              monto_neto_cop:  montoNeto,
              ref_code:        referralCode ?? undefined,
              fecha_pago:      payment.date_approved || payment.date_created || new Date().toISOString(),
            };

            // Paso 1: encolar en hub_outbox (fail-open — no bloquea el cobro).
            // ignoreDuplicates: true → si MP reintenta el webhook y el registro ya
            // existe, no sobreescribe (idempotente). El admin client ya fue creado
            // al inicio del handler con createAdminClient() (service_role).
            let enqueued = false;
            try {
              const { error: upsertErr } = await admin
                .from("hub_outbox")
                .upsert(
                  { mp_payment_id: mpPaymentId, payload: hubPayload, status: "pending" },
                  { onConflict: "mp_payment_id", ignoreDuplicates: true },
                );
              if (upsertErr) {
                // ANTES se dejaba pasar "para no bloquear la respuesta a MP", y el
                // resultado era plan otorgado sin comisión: el cron no puede drenar
                // lo que nunca se encoló y MP, al recibir 200, no reintenta jamás.
                // Devolver 500 no cuesta nada: el upsert de users_premium es
                // idempotente, el evento sigue en 'processing' para el reintento y
                // el Hub deduplica por mp_payment_id.
                console.error("[mp-webhook] hub_outbox upsert error; se pide reintento a MP:", upsertErr.message);
                return res.status(500).json({ error: "No se pudo encolar la notificación al hub" });
              } else {
                enqueued = true;
              }
            } catch (enqEx) {
              console.error("[mp-webhook] hub_outbox upsert excepción:", enqEx?.message);
            }

            // Paso 2: intentar envío inmediato best-effort (solo si el encolado fue ok).
            // Si falla, el registro queda en 'pending' para que el cron lo reintente.
            if (enqueued) {
              try {
                const r = await notificarPagoAlHub(hubPayload);
                if (r.ok || r.duplicado) {
                  // Envío exitoso: marcar como sent. Guard .eq("status","pending") evita
                  // sobrescribir si el cron ya lo procesó en paralelo (edge case).
                  const { error: sentErr } = await admin
                    .from("hub_outbox")
                    .update({ status: "sent", sent_at: new Date().toISOString(), attempts: 1 })
                    .eq("mp_payment_id", mpPaymentId)
                    .eq("status", "pending");
                  if (sentErr) {
                    console.warn("[mp-webhook] hub_outbox marcar sent falló:", sentErr.message);
                  } else {
                    console.log("[mp-webhook] hub notificado y outbox marcado sent. mp_payment_id:", mpPaymentId, "txn:", r.transaccion_id);
                  }
                } else {
                  // Hub respondió con error: dejar en failed para reintento del cron.
                  // next_attempt_at = ahora + 2 min (primer backoff).
                  const nextAt = new Date(Date.now() + 2 * 60 * 1000).toISOString();
                  const { error: failErr } = await admin
                    .from("hub_outbox")
                    .update({
                      status: "failed",
                      attempts: 1,
                      last_error: String(r.error ?? "hub respondió !ok").slice(0, 500),
                      next_attempt_at: nextAt,
                    })
                    .eq("mp_payment_id", mpPaymentId)
                    .eq("status", "pending");
                  if (failErr) {
                    console.warn("[mp-webhook] hub_outbox marcar failed falló:", failErr.message);
                  } else {
                    console.warn("[mp-webhook] hub no respondió ok; outbox en failed para reintento. mp_payment_id:", mpPaymentId, "error:", r.error);
                  }
                }
              } catch {
                // Fail-open: la excepción de red/timeout del hub no propaga.
                // El registro sigue en 'pending' y el cron lo reintentará.
                // No logueamos el mensaje de la excepción (puede contener payload
                // con datos del pagador — A-2).
                console.error("[mp-webhook] hub envío inmediato excepción (omitida); outbox queda pending para cron.");
              }
            }
          } // cierre else (payerEmail no vacío)
        } // cierre else (montos válidos — !montos === false)
      }

      // Al final, para que un fallo aquí no deje sin avisar el pago al hub. También
      // con un pago repetido: es como MP reintenta la cancelación que faltó.
      await cancelarRetiradas(admin, userId, mpToken);

      await markProcessed();
      return res.status(200).json({ ok: true, processed: "payment", user: userId });
    }

    await markProcessed();
    return res.status(200).json({ ok: true, info: `evento ${type} ignorado` });
  } catch (err) {
    // Loguear el detalle real server-side (Vercel logs) sin exponerlo al caller.
    // err.message puede contener connection strings, tokens parciales u otros
    // datos internos; nunca debe llegar al body de respuesta que MP recibe
    // y potencialmente loguea en su dashboard.
    console.error("[mp-webhook] internal:", err);
    return res.status(500).json({ error: "internal error" });
  }
}
