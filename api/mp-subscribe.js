// Crea una suscripción recurrente en Mercado Pago para el tier elegido.
// Devuelve el init_point (URL a la que el frontend redirige al usuario
// para autorizar el pago).
//
// Body: { tier: 'pro_solo' | 'pro_team' | 'pro_power' }
// Returns: { init_point, preapproval_id }

import {
  applyCors,
  createAdminClient,
  enforceRateLimit,
  fetchWithTimeout,
  getAuthenticatedUser,
  getBearerToken,
  handleApiError,
  planVivo,
} from "./_auth.js";
import { conIntento, conRetirada, esperaPrimerPago, guardarPlan, hubSigueVivo, intentosDe, leerPlan, planAlDia } from "./mp-webhook.js";
import { PLANS, PLAN_CURRENCY, PLAN_FREQUENCY, wompiActivo } from "../src/plans.js";

export const config = { runtime: "nodejs", maxDuration: 30 };

const EN_ESPERA = "ya autorizaste un pago y Mercado Pago lo está confirmando. Tu plan se activa solo cuando llegue; si en 24 horas no ha llegado, podrás intentarlo otra vez.";
const YA_TIENE_PLAN = "ya tienes un plan que se cobra por Soft a Tu Medida y así pagarías dos. Primero cancélalo desde su panel: conservas los días que ya pagaste y puedes comprar este enseguida.";

// Helpers locales: _auth.js no exporta assertNonNull, así que la inlineo aquí
// de forma defensiva si no existiera.
function ensure(value, msg, status = 500) {
  if (!value) {
    const err = new Error(msg); err.status = status; throw err;
  }
  return value;
}

const getAppBaseUrl = () =>
  process.env.APP_BASE_URL ||
  (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "https://w-planner.vercel.app");

export default async function handler(req, res) {
  applyCors(req, res);
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  // Con Wompi activo solo llega aquí una pestaña con la versión anterior de la app.
  if (wompiActivo(process.env)) return res.status(409).json({ error: "Recarga la página para pagar" });

  try {
    const { tier, referral_code: referralCodeFromBody } = req.body || {};
    // Catálogo de planes definido en código (src/plans.js): editar un precio
    // allí cambia lo que se cobra aquí, sin tocar la BD ni el panel de MP.
    const plan = PLANS[tier];
    if (!plan || !plan.purchasable) {
      return res.status(400).json({ error: "tier inválido" });
    }

    const token = getBearerToken(req);
    const user = await getAuthenticatedUser(token, { paraComprar: true });

    const mpToken = ensure(process.env.MP_ACCESS_TOKEN, "MP_ACCESS_TOKEN no esta configurado", 503);

    // Validar el admin de Supabase ANTES de crear la preapproval (H-019): si
    // falta la service_role no podríamos registrar el pending y el usuario pagaría
    // quedando sin upgrade. Fail-closed: 503 antes de iniciar el cobro.
    const admin = ensure(createAdminClient(), "Supabase admin no esta configurado", 503);

    await enforceRateLimit(admin, { key: `mp-subscribe:${user.id}`, max: 10, windowSeconds: 3600 });

    // Sin saber qué plan tiene no se puede registrar el intento sin pisarlo: si la
    // lectura falla, lanza. Cuenta cualquier autorización suya, no solo la última.
    // Con una suscripción viva en el Hub no se abre otra aquí; cancelada y con días, sí.
    const impedimento = async (fila) => {
      if (intentosDe(fila?.metadata).some(esperaPrimerPago)) return EN_ESPERA;
      return (await hubSigueVivo(admin, user.id, fila, { enPausa: true })) ? YA_TIENE_PLAN : null;
    };
    const antes = await impedimento(await leerPlan(admin, user.id));
    if (antes) return res.status(409).json({ error: antes });

    // ── Resolución del referral_code ──────────────────────────────────────────
    // Precedencia: body del request (frontend lo envía si capturó ?ref= vía
    // localStorage) > user_referrals en DB (guardado en sesión previa).
    // Si ninguno está disponible, referralCode queda null y el external_reference
    // incluye el tercer segmento vacío para que el parser sepa que hay 3 partes.
    let referralCode = null;

    if (referralCodeFromBody && typeof referralCodeFromBody === "string") {
      // Validación estricta: exactamente 8 caracteres alfanuméricos en mayúsculas.
      // Mismo formato que emite el hub y que valida useReferralCapture.
      // No se normaliza con .toUpperCase() — si llega en minúsculas o con guiones,
      // el código es inválido y se descarta silenciosamente (fail-open: no bloquea
      // el cobro, simplemente no se atribuye comisión). El regex permisivo anterior
      // ([A-Z0-9a-z_-]{4,20}) permitía "immunization attacks" vía external_reference.
      if (/^[A-Z0-9]{8}$/.test(referralCodeFromBody.trim())) {
        referralCode = referralCodeFromBody.trim();
      } else {
        console.warn("[mp-subscribe] referral_code con formato inválido ignorado:", referralCodeFromBody);
      }
    }

    if (!referralCode) {
      // Fallback: buscar en DB por si lo guardamos en una sesión anterior
      try {
        const { data: referralRow } = await admin
          .from("user_referrals")
          .select("referral_code")
          .eq("user_id", user.id)
          .maybeSingle();
        if (referralRow?.referral_code) {
          referralCode = referralRow.referral_code;
        }
      } catch (refErr) {
        // Fail-open: si la tabla no existe o la query falla, no bloqueamos el cobro.
        console.warn("[mp-subscribe] No se pudo leer user_referrals:", refErr?.message);
      }
    }

    // Si llegó un referral_code válido desde el body, persistirlo en DB para
    // que esté disponible en renovaciones futuras. ON CONFLICT DO NOTHING:
    // el primero que llega gana (lifetime attribution).
    if (referralCodeFromBody && referralCode) {
      try {
        // Si esto no se graba, el afiliado pierde la atribucion de todas las
        // renovaciones futuras. No bloquea el cobro, pero tiene que verse.
        const { error: refErr } = await admin.from("user_referrals").upsert(
          {
            user_id:      user.id,
            referral_code: referralCode,
            source:        "body",
          },
          { onConflict: "user_id", ignoreDuplicates: true },
        );
        if (refErr) console.error("[mp-subscribe] no se pudo persistir user_referrals (se pierde la atribucion):", refErr.message);
      } catch (upsertErr) {
        console.error("[mp-subscribe] excepcion persistiendo user_referrals:", upsertErr?.message);
      }
    }

    const baseUrl = getAppBaseUrl();
    // Vuelve a la raíz de la SPA con un flag que el frontend detecta para
    // mostrar la confirmación del pago (no hay router, /billing/return no existe
    // como ruta). MP añade sus propios params (?preapproval_id=...&...) con '&'.
    const backUrl = `${baseUrl}/app?billing=return`;

    // Cobro recurrente inline (auto_recurring) con precio y frecuencia del
    // catálogo en código. No usamos preapproval_plan_id porque los planes no se
    // crean en el panel de MP — viven en src/plans.js.
    //
    // external_reference usa formato extendido de 3 segmentos: "userId:tier:refCode"
    // El tercer segmento es vacío si no hay referral — así el parser siempre sabe
    // que hay 3 segmentos y es backward-compatible con preapprovals antiguas de 2.
    const preapprovalBody = {
      reason: `Productivity-Plus · ${plan.displayName}`,
      external_reference: `${user.id}:${tier}:${referralCode || ""}`,
      payer_email: user.email,
      back_url: backUrl,
      status: "pending",
      auto_recurring: {
        frequency: PLAN_FREQUENCY.frequency,
        frequency_type: PLAN_FREQUENCY.frequency_type,
        transaction_amount: plan.priceCop,
        currency_id: PLAN_CURRENCY,
      },
    };

    const mpRes = await fetchWithTimeout("https://api.mercadopago.com/preapproval", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${mpToken}`,
      },
      body: JSON.stringify(preapprovalBody),
    });
    const mpData = await mpRes.json().catch(() => ({}));
    if (!mpRes.ok) {
      console.error("[mp-subscribe] MP error:", mpData);
      return res.status(502).json({ error: "Mercado Pago rechazó la suscripción" });
    }

    // Guarda el preapproval_id como pending en users_premium para reconciliar
    // cuando llegue el webhook. El admin (service_role) ya quedó validado arriba.
    // #2 — Chequear el error: si el registro pending no se pudo guardar, no
    // iniciar el cobro. El usuario pagaría sin que tengamos registro del intento,
    // dificultando la reconciliación. Coherente con H-019 (fail-closed antes del cobro).
    // OJO: abrir el checkout NO puede tocar un plan vivo: ni activo, ni de baja o
    // en pausa con días pagados. Ahí solo se anota el intento; tampoco se cambia
    // mp_preapproval_id, o la baja de la suscripción que de verdad lo sostiene no
    // se reconocería. El webhook fija el id al aprobarse el primer pago.
    // Se vuelve a leer: durante la llamada a MP pudo entrar un cobro, también del Hub, o
    // autorizarse otro pago. Sin init_point, el recién creado no se puede autorizar.
    const real = await leerPlan(admin, user.id);
    const ahora = await impedimento(real);
    if (ahora) return res.status(409).json({ error: ahora });
    const filaActual = planAlDia(real);
    const id = String(mpData.id);
    const metadata = {
      ...conIntento(filaActual?.metadata, id, { id, tier, creado_en: new Date().toISOString() }),
      target_tier: tier,
    };
    try {
      await guardarPlan(admin, user.id, filaActual, planVivo(filaActual)
        ? { metadata }
        : {
            tier: "free",          // se promueve a 'pro_*' cuando llegue el webhook
            status: "pending",
            mp_preapproval_id: id,
            mp_payer_email: user.email,
            metadata: conRetirada(metadata, filaActual?.mp_preapproval_id, id, "anterior"),
          });
    } catch (e) {
      console.error("[mp-subscribe] no se pudo registrar el intento:", e?.message);
      return res.status(500).json({ error: "No se pudo registrar la suscripción. Intenta de nuevo." });
    }

    return res.status(200).json({
      init_point: mpData.init_point,
      preapproval_id: mpData.id,
      tier: tier,
      price_cop: plan.priceCop,
    });
  } catch (err) {
    return handleApiError(err, res);
  }
}
