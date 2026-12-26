// ── subscription-portal.js ────────────────────────────────────────────────────
// POST /api/subscription-portal  → cancela en Mercado Pago TODAS las suscripciones
//   vivas del usuario, también la que quedó debajo de un plan del Hub.
//     200 { ok, cancelado: true }           no queda ninguna viva
//     200 { ok, cancelado: false, faltan }  solo queda la del Hub, que se cancela en su panel
//     502 { error, faltan }                 alguna de Mercado Pago no se pudo cancelar
//   Las suscripciones salen de la fila del usuario, nunca del cuerpo.
//
// POST con { no_acepto: true }  → quien no acepta los textos: cancela lo que se renueve,
//   en el Hub y en Mercado Pago. Conserva lo pagado; no se devuelve dinero.
//     200 { ok, cancelado: true, hasta }    comprobado: nada puede volver a cobrar
//     502 / 503 { error }                   sin confirmar, o no se pudo leer el plan
//
// GET /api/subscription-portal?plan=1  → { hasta, renueva, cancelable } (ver periodoPagado)
//
// GET /api/subscription-portal
//   200 { url, mp_viva, hub_viva }     503 { error, mp_viva, hub_viva } sin panel del Hub
//   403 { error, … }  plan vigente del Hub y textos sin aceptar: se cancela con «No acepto»
//   falta_aceptar     solo aparece si hay que aceptar antes de comprar (null: sin comprobar)
//
// mp_viva / hub_viva: ¿tiene la cuenta que consulta una suscripción que pueda volver a
// cobrarle por Mercado Pago / por el Hub? true, false o null si no se pudo comprobar.
//
// Devuelve la URL FIRMADA del panel central del Hub (/mi-suscripcion) para el
// usuario autenticado, que el cliente usa para navegar y gestionar o cancelar su
// plan (flujo de retención: motivo → oferta → confirmar).
//
// El email se toma del JWT verificado server-side (getAuthenticatedUser), NUNCA
// del body/query. El HUB_WEBHOOK_SECRET no sale del servidor: acá solo se
// devuelve el link ya firmado.
//
// El GET va sin rate-limit dedicado: el endpoint es autenticado y solo firma el email
// PROPIO del usuario; la protección de dinero (rate-limit por IP + app_slug)
// vive en los endpoints /api/suscripciones/gestion/* del Hub.
// ─────────────────────────────────────────────────────────────────────────────

import {
  applyCors,
  createAdminClient,
  enforceRateLimit,
  getAuthenticatedUser,
  getBearerToken,
  handleApiError,
  periodoPagado,
} from "./_auth.js";
import { cancelarEnHub, construirUrlPortalHub } from "./_hub-portal.js";
import {
  aplicarPreapproval,
  cancelarPreapproval,
  conIntento,
  guardarPlan,
  hubSigueVivo,
  intentosDe,
  leerPlan,
  mpSigueVivo,
  parseExternalReference,
  sostienePlan,
} from "./mp-webhook.js";
import { PLANS, PLAN_CONTACT_EMAIL } from "../src/plans.js";

export const config = { runtime: "nodejs", maxDuration: 30 };

const VIA_MANUAL = "Cancélala desde tu cuenta de Mercado Pago, en la sección Suscripciones, "
  + `o escríbenos a ${PLAN_CONTACT_EMAIL} y la cancelamos por ti.`;

async function cancelarEnMercadoPago(user, res) {
  const admin = createAdminClient();
  const mpToken = process.env.MP_ACCESS_TOKEN;
  if (!admin || !mpToken) {
    return res.status(503).json({ error: `Ahora no podemos cancelar desde aquí. ${VIA_MANUAL}` });
  }
  await enforceRateLimit(admin, { key: `mp-cancel:${user.id}`, max: 10, windowSeconds: 3600 });

  const fila = await leerPlan(admin, user.id);
  const m = fila?.metadata || {};
  const actual = fila?.mp_preapproval_id;
  const retiradas = m.mp_retiradas || {};
  const ids = [...new Set([actual, ...Object.keys(retiradas), ...intentosDe(m).filter((i) => !i.cancelado).map((i) => i.id)])]
    .filter((id) => id && /^[A-Za-z0-9_-]+$/.test(id))
    .filter((id) => retiradas[id] !== "cancelada" || sostienePlan(fila, id));
  if (!ids.length) return res.status(409).json({ error: "Tu plan no se paga por Mercado Pago." });
  const hub = await hubSigueVivo(admin, user.id, fila);

  const resultados = await Promise.all(ids.map(async (id) => {
    try {
      const r = await cancelarPreapproval(id, mpToken);
      // La que da el plan tiene que existir y estar autorizada: decir "cancelado"
      // de otra cosa dejaría viva la suscripción de verdad.
      if (sostienePlan(fila, id) && (r.estado === "pendiente" || !r.existia)) throw Object.assign(new Error("la suscripción anotada no es la que cobra"), { pa: r.pa });
      return { id, ...r };
    } catch (error) {
      console.error("[subscription-portal] no se pudo cancelar en MP:", id, error?.message);
      return { id, error, pa: error?.pa };
    }
  }));

  // El aviso de MP hará lo mismo: si esto falla, las bajas ya son reales.
  try {
    for (const { id, estado, pa } of resultados) {
      if (estado === "cancelada" && pa) {
        await aplicarPreapproval(admin, user.id, parseExternalReference(pa.external_reference).tier ?? fila.tier, { ...pa, id });
      }
    }
    const marcas = resultados.filter(({ id }) => !sostienePlan(fila, id)).flatMap(({ id, estado, error }) =>
      error ? [[id, "falta"]] : estado === "cancelada" && (id === actual || retiradas[id]) ? [[id, "cancelada"]] : []);
    // Una que nunca se autorizó no cobra, pero su enlace aún sirve: es una compra abierta.
    const abiertas = resultados.filter(({ id, estado }) =>
      estado === "pendiente" && !sostienePlan(fila, id) && !intentosDe(m).some((i) => i.id === id));
    if (marcas.length || abiertas.length) {
      const ahora = await leerPlan(admin, user.id);
      let metadata = { ...ahora.metadata, mp_retiradas: { ...ahora.metadata?.mp_retiradas, ...Object.fromEntries(marcas) } };
      for (const { id, pa } of abiertas) {
        delete metadata.mp_retiradas[id];
        metadata = conIntento(metadata, id, { id, tier: parseExternalReference(pa?.external_reference).tier });
      }
      await guardarPlan(admin, user.id, ahora, { metadata });
    }
  } catch (e) {
    console.error("[subscription-portal] cancelada en MP; falta reflejarla:", e?.message);
  }

  const fallidas = resultados.filter((r) => r.error);
  const faltan = [
    ...fallidas.map(({ id, pa }) => {
      const tier = parseExternalReference(pa?.external_reference).tier
        ?? intentosDe(m).find((i) => i.id === id)?.tier ?? (sostienePlan(fila, id) ? fila.tier : null);
      return { via: "mercadopago", id, plan: PLANS[tier]?.displayName ?? null };
    }),
    ...(hub ? [{ via: "hub" }] : []),
  ];
  if (!fallidas.length) return res.status(200).json({ ok: true, cancelado: !hub, ...(hub ? { faltan } : {}) });

  const cuales = faltan.filter((f) => f.via === "mercadopago")
    .map((f) => (f.plan ? `la del plan ${f.plan} (número ${f.id})` : `la número ${f.id}`)).join(" y ");
  return res.status(502).json({
    error: `No pudimos cancelar en Mercado Pago ${cuales}: puede volver a cobrarte. ${VIA_MANUAL}`
      + (hub ? " También falta tu suscripción de Soft a Tu Medida: cancélala desde su panel." : ""),
    faltan,
  });
}

// Solo se dice "cancelado" si al volver a leer no queda nada que pueda cobrar.
async function noAceptar(req, user, res) {
  // Pudo aceptar en otra pestaña: entonces no se cancela nada.
  const falta = await faltaAceptar(req);
  if (falta !== true) {
    return res.status(falta === false ? 409 : 503).json({ error: falta === false
      ? "Ya aceptaste los textos, así que NO se canceló nada. Recarga la página."
      : "No pudimos comprobar tu aceptación, así que NO se canceló nada. Intenta de nuevo en unos minutos." });
  }
  const admin = createAdminClient();
  let plan;
  try {
    plan = await periodoPagado(admin, user.id);
  } catch (e) {
    console.error("[subscription-portal] no se pudo leer el plan:", e?.message);
    return res.status(503).json({ error: "No pudimos consultar tu plan, así que NO se canceló nada. Intenta de nuevo en unos minutos." });
  }
  if (!plan.cancelable) return res.status(200).json({ ok: true, cancelado: true, hasta: plan.hasta });
  await enforceRateLimit(admin, { key: `no-acepta:${user.id}`, max: 5, windowSeconds: 600 });

  let errorMp = null;
  try {
    if (await hubSigueVivo(admin, user.id, await leerPlan(admin, user.id), { enPausa: true })) {
      // Lo mismo que hará el aviso del Hub, y con su mismo id: cuando llegue no se repite.
      const bajas = (await cancelarEnHub(user.email)).map((id) => ({
        user_id: user.id, evento_id: `subcancel:${id}`, tipo: "cancelacion", suscripcion_id: id,
        fecha: new Date().toISOString(), datos: { motivo: "no_acepta_textos" },
      }));
      if (bajas.length) {
        const { error } = await admin.from("hub_suscripcion_hechos")
          .upsert(bajas, { onConflict: "user_id,evento_id", ignoreDuplicates: true });
        if (error) throw new Error(`anotar la baja: ${error.message}`);
      }
    }
  } catch (e) {
    console.error("[subscription-portal] no acepta: el Hub no confirmó la baja:", e?.message);
  }
  try {
    if (mpSigueVivo(await leerPlan(admin, user.id))) {
      const r = await cancelarEnMercadoPago(user, { status: (status) => ({ json: (cuerpo) => ({ status, ...cuerpo }) }) });
      if (r.status !== 200) errorMp = r.error;
    }
    plan = await periodoPagado(admin, user.id);
    if (!errorMp && !plan.cancelable) return res.status(200).json({ ok: true, cancelado: true, hasta: plan.hasta });
  } catch (e) {
    console.error("[subscription-portal] no acepta: sin confirmar:", e?.message);
  }
  return res.status(502).json({
    error: errorMp ?? "No pudimos confirmar la cancelación: cuenta con que tu plan NO está cancelado y se puede volver a cobrar. "
      + `Inténtalo de nuevo en unos minutos o escríbenos a ${PLAN_CONTACT_EMAIL}.`,
  });
}

// ¿Falta aceptar los textos? true, false o null si no se pudo comprobar.
async function faltaAceptar(req) {
  try {
    await getAuthenticatedUser(getBearerToken(req), { paraComprar: true });
    return false;
  } catch (e) {
    return e?.status === 403 ? true : null;
  }
}

// Comprar exige aceptar, también en pausa o en mora. En el panel del Hub se puede pagar o cambiar
// de plan: quien no aceptó cancela su plan vigente con «No acepto» (`cerrado`). En mora, en pausa
// o sin poder leerlo, el panel sigue abierto para cancelar.
async function sinPermiso(req, user, { mp_viva, hub_viva }) {
  // Sin saber qué suscripciones hay, la app no abre ningún pago.
  if (mp_viva === null && hub_viva === null) return {};
  const admin = createAdminClient();
  const fila = hub_viva ? await leerPlan(admin, user.id).catch(() => undefined) : undefined;
  // Sin fila no hay plan con el que entrar sin aceptar: la pantalla de los textos impide comprar.
  if (fila === null) return {};
  const falta = await faltaAceptar(req);
  if (falta === false) return {};
  const plan = falta && fila ? await periodoPagado(admin, user.id).catch(() => null) : null;
  const vigenteEnHub = !!plan?.hasta && await hubSigueVivo(admin, user.id, fila).catch(() => false);
  return { falta_aceptar: falta, cerrado: vigenteEnHub };
}

async function suscripcionesVivas(userId) {
  try {
    const admin = createAdminClient();
    const fila = await leerPlan(admin, userId);
    return { mp_viva: mpSigueVivo(fila), hub_viva: await hubSigueVivo(admin, userId, fila, { enPausa: true }) };
  } catch (e) {
    console.error("[subscription-portal] no se pudo comprobar qué suscripciones tiene:", e?.message);
    return { mp_viva: null, hub_viva: null };
  }
}

export default async function handler(req, res) {
  applyCors(req, res);
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    // Quien no acepta los textos vigentes igual puede ver y cancelar su plan.
    const user = await getAuthenticatedUser(getBearerToken(req), { sinAceptacion: true });
    if (req.method === "POST") {
      return req.body?.no_acepto === true ? await noAceptar(req, user, res) : await cancelarEnMercadoPago(user, res);
    }
    if (req.query?.plan === "1") return res.status(200).json(await periodoPagado(createAdminClient(), user.id));
    if (!user.email) {
      return res.status(400).json({ error: "Tu cuenta no tiene un email asociado." });
    }

    const vivas = await suscripcionesVivas(user.id);
    const { cerrado, ...falta } = await sinPermiso(req, user, vivas);
    if (cerrado) {
      return res.status(403).json({ error: "Primero acepta los textos vigentes, o toca «No acepto» en la pantalla de los textos para cancelar tu plan.", ...vivas, ...falta });
    }
    const url = construirUrlPortalHub(user.email);
    if (!url) {
      return res.status(503).json({ error: "El panel de gestión no está disponible ahora.", ...vivas });
    }

    return res.status(200).json({ url, ...vivas, ...falta });
  } catch (err) {
    return handleApiError(err, res);
  }
}
