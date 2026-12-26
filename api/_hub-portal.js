// ── _hub-portal.js ────────────────────────────────────────────────────────────
// Construye el "link firmado" hacia el panel central de gestión de suscripción
// del Hub (Soft a Tu Medida): {HUB}/mi-suscripcion?app&email&ts&sig
//
// Gemelo de firma de _hub-client.js (firmar), pero el "body" firmado es el EMAIL
// normalizado, que es exactamente lo que el Hub verifica en su
// lib/suscripciones/link-firmado.ts:
//
//   sig = HMAC-SHA256(webhook_secret, `${slug}.${ts}.${emailNorm}`)
//
// El Hub normaliza el email igual (trim + lowercase) antes de verificar, así que
// ambos lados firman el MISMO string. La ventana del Hub es de 30 min.
//
// SEGURIDAD: vive en api/ (serverless), NUNCA en el bundle del SPA — el
// HUB_WEBHOOK_SECRET jamás llega al cliente. El link firmado se devuelve por
// fetch autenticado y el navegador navega a él.
//
// Env (ya existentes, mismas que _hub-client.js): HUB_WEBHOOK_URL (de su origin
// se deriva la base del Hub), HUB_APP_SLUG, HUB_WEBHOOK_SECRET.
// ─────────────────────────────────────────────────────────────────────────────

import crypto from "node:crypto";

/**
 * Devuelve la URL absoluta y firmada del panel /mi-suscripcion del Hub para
 * este email, o null si faltan las variables de entorno del Hub.
 * @param {string} email
 * @returns {string | null}
 */
export function construirUrlPortalHub(email) {
  const secret = process.env.HUB_WEBHOOK_SECRET;
  const slug = process.env.HUB_APP_SLUG;
  const webhookUrl = process.env.HUB_WEBHOOK_URL;

  if (!secret || !slug || !webhookUrl) {
    console.warn(
      "[hub-portal] Faltan variables del Hub (HUB_WEBHOOK_URL, HUB_APP_SLUG, " +
        "HUB_WEBHOOK_SECRET). No se puede construir el link.",
    );
    return null;
  }

  // La base del Hub es el origin del webhook (mismo dominio, sin el path).
  let baseUrl;
  try {
    baseUrl = new URL(webhookUrl).origin;
  } catch {
    console.warn("[hub-portal] HUB_WEBHOOK_URL no es una URL válida.");
    return null;
  }

  const emailNorm = String(email ?? "").trim().toLowerCase();
  if (!emailNorm) return null;

  const ts = Date.now().toString();
  // Mismo formato que el Hub verifica: `${slug}.${ts}.${email}` (email = body).
  const sig = crypto
    .createHmac("sha256", secret)
    .update(`${slug}.${ts}.${emailNorm}`)
    .digest("hex");

  const qs = new URLSearchParams({ app: slug, email: emailNorm, ts, sig });
  return `${baseUrl}/mi-suscripcion?${qs.toString()}`;
}

/**
 * Cancela en el Hub las suscripciones de este correo. Devuelve los ids que canceló
 * (ninguno si ya lo estaban) y lanza si el Hub no lo confirmó. Repetirlo no hace nada.
 * @param {string} email
 * @returns {Promise<string[]>}
 */
export async function cancelarEnHub(email) {
  const secret = process.env.HUB_WEBHOOK_SECRET;
  const slug = process.env.HUB_APP_SLUG;
  const correo = String(email ?? "").trim().toLowerCase();
  if (!secret || !slug || !process.env.HUB_WEBHOOK_URL || !correo) throw new Error("falta la configuración del Hub");
  const url = `${new URL(process.env.HUB_WEBHOOK_URL).origin}/api/wompi/suscripciones/cancelar-por-email`;
  const body = JSON.stringify({ cliente_email: correo, motivo: "no_acepta_textos" });
  const pedir = () => {
    const ts = Date.now().toString();
    return fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Hub-Version": "1",
        "X-App-Slug": slug,
        "X-Timestamp": ts,
        "X-Signature": crypto.createHmac("sha256", secret).update(`${slug}.${ts}.${body}`).digest("hex"),
      },
      body,
      signal: AbortSignal.timeout(6000),
    });
  };
  let res = await pedir();
  // Un 500 puede llegar con la baja ya hecha y el aviso pendiente: repetir lo aclara.
  if (res.status >= 500) res = await pedir();
  const datos = await res.json().catch(() => null);
  if (!res.ok || datos?.ok !== true) throw new Error(`el Hub respondió ${res.status}`);
  return Array.isArray(datos.canceladas_ids) ? datos.canceladas_ids.filter((id) => typeof id === "string") : [];
}
