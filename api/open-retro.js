// Abre el período de retrospectiva para un sprint:
//   1. Crea sprint_retro_periods con closes_at = +7 días.
//   2. Envía correo de invitación a participantes que respondieron tareas
//      del sprint (resolución por email via project_members).
//
// Body: { sprintId, trigger?: 'manual'|'sprint_closed'|'end_date_passed' }
// Llamadores: cron (via X-Cron-Secret) o owner del proyecto.

import {
  applyCors,
  assertProjectAccess,
  createSupabase,
  fetchWithTimeout,
  createAdminClient,
  enforceRateLimit,
  getAuthenticatedUser,
  getBearerToken,
  handleApiError,
  requirePositiveInt,
  secretoValido,
} from "./_auth.js";
import { getResendConfig } from "./_email.js";
import { escapeHtml, layout, heading, paragraph, ctaButton, COLOR, FONT_STACK } from "./_email-brand.js";

export const config = { runtime: "nodejs", maxDuration: 30 };

// Constructor puro: mismo layout de marca que api/invite.js y las
// plantillas de Supabase Auth. `sprintName` es el único dato con nombre
// libre elegido por una persona (el nombre del sprint) y antes NO se
// escapaba — un nombre de sprint con `<script>` se habría ejecutado en la
// bandeja de entrada de todo el equipo. Se escapa aquí, junto con el resto
// de valores por defensa en profundidad, aunque `projectName`, `appUrl` y
// `closesAtLocal` los construye el propio backend.
export function buildRetroEmailHtml({ sprintName, projectName, closesAtLocal, appUrl }) {
  const safeSprintName = escapeHtml(sprintName || "Sprint");
  const safeProjectName = escapeHtml(projectName);
  const safeClosesAtLocal = escapeHtml(closesAtLocal);
  const safeAppUrl = escapeHtml(appUrl);

  const contentHtml = `
      ${heading("Retro del Sprint pendiente")}
      ${paragraph(`<strong style="color:${COLOR.ink};">${safeSprintName}</strong> · ${safeProjectName}`)}
      ${paragraph("Hola,")}
      ${paragraph(`El sprint <strong style="color:${COLOR.ink};">${safeSprintName}</strong> cerró. Tu opinión es importante para entender cómo se está sintiendo el equipo y qué patrones repetir o ajustar el próximo ciclo.`)}
      ${paragraph(`Tienes hasta <strong style="color:${COLOR.ink};">${safeClosesAtLocal}</strong> para responder. Toma menos de 5 minutos:`)}
      <ul style="margin:0 0 20px;padding-left:20px;font-family:${FONT_STACK};font-size:14.5px;line-height:1.7;color:${COLOR.inkSoft};">
        <li>Emoji de cómo te sentiste al cerrar el sprint</li>
        <li>Un párrafo de lo que te gustó</li>
        <li>Un párrafo de lo que no te gustó</li>
        <li>Tres señalizaciones sobre tus compañeros del sprint</li>
      </ul>
      ${paragraph("Esta retro no es anónima. Tu nombre se guarda junto a tu respuesta. La app no lo muestra en los resultados, pero quien dirige el proyecto podría llegar a conocerlo. De las menciones a compañeros, la app le muestra solo el total. Tus textos también se usan en los informes con IA del equipo. No escribas datos de salud ni otros datos íntimos.")}
      ${ctaButton(safeAppUrl, "Responder ahora")}`;

  return layout({
    title: `Retro pendiente · ${safeSprintName}`,
    preheader: `Retro pendiente del sprint ${safeSprintName} · responde en menos de 5 minutos`,
    contentHtml,
  });
}

// Resend no admite más de 50 destinatarios por correo.
const MAX_DESTINATARIOS = 50;

// El nombre del sprint lo escribe el usuario y va en el asunto y en el cuerpo: sin
// saltos de línea, caracteres de control ni etiquetas, y recortado.
const nombreParaCorreo = (nombre) => {
  const limpio = String(nombre || "").replace(/[\p{C}\p{Z}<>]+/gu, " ").trim() || "Sprint";
  const letras = [...limpio];
  return letras.length > 60 ? `${letras.slice(0, 59).join("").trim()}…` : limpio;
};

const getAppBaseUrl = () =>
  process.env.APP_BASE_URL ||
  (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "https://w-planner.vercel.app");

export default async function handler(req, res) {
  applyCors(req, res);
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  try {
    const { sprintId, trigger = "manual" } = req.body || {};
    requirePositiveInt(sprintId, "sprintId");

    // Autenticación: owner del proyecto via Bearer, O cron via X-Cron-Secret.
    const isInternal = secretoValido(req.headers["x-cron-secret"], process.env.CRON_SECRET);

    const admin = createAdminClient();
    if (!admin) return res.status(503).json({ error: "Supabase admin no configurado" });

    // Obtiene sprint y proyecto.
    const { data: sprint } = await admin.from("sprints").select("*").eq("id", sprintId).single();
    if (!sprint) return res.status(404).json({ error: "Sprint no encontrado" });

    if (!isInternal) {
      const token = getBearerToken(req);
      const user = await getAuthenticatedUser(token);
      const supabase = createSupabase(token);
      await assertProjectAccess(supabase, user, sprint.project_id, { ownerOnly: true });
      // Por usuario y no por tablero: recrear el tablero no reinicia el límite.
      await enforceRateLimit(admin, { key: `open-retro:${user.id}`, max: 20, windowSeconds: 86400, estricto: true });
      // Al cron ya se la da filtrada por plan retros_pendientes.
      const { data: conPlan, error: planErr } = await admin.rpc("project_has_feature", {
        p_project_id: sprint.project_id, p_feature: "team_pulse",
      });
      if (planErr) throw new Error("no se pudo comprobar el plan: " + planErr.message);
      if (conPlan !== true) {
        return res.status(402).json({ error: "Las retros por correo necesitan un plan con pulso del equipo y la IA activa en este tablero." });
      }
    }
    // Dos peticiones a la vez (doble clic, o el cron y el dueño) no envían doble.
    await enforceRateLimit(admin, { key: `open-retro:sprint:${sprintId}`, max: 1, windowSeconds: 60, estricto: true });

    // El cron no reabre ni alarga una retro que ya se avisó.
    const { data: previo, error: previoErr } = await admin.from("sprint_retro_periods")
      .select("id, notifications_sent").eq("sprint_id", sprintId).maybeSingle();
    if (previoErr) throw new Error("no se pudo leer la retro: " + previoErr.message);
    if (previo?.notifications_sent && isInternal) {
      return res.status(200).json({ ok: true, period_id: previo.id, info: "notifications already sent" });
    }

    // Crea período (UNIQUE en sprint_id, así que upsert por idempotencia).
    const closesAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const { data: period, error: periodErr } = await admin
      .from("sprint_retro_periods")
      .upsert(
        { sprint_id: sprintId, project_id: sprint.project_id, trigger, closes_at: closesAt, status: "open" },
        { onConflict: "sprint_id" }
      )
      .select("*")
      .single();
    if (periodErr) throw new Error("no se pudo abrir la retro: " + periodErr.message);

    // Identifica participantes: personas que tocaron tareas en el sprint.
    const { data: tasks } = await admin
      .from("tasks")
      .select("responsible")
      .eq("sprint_id", sprintId);
    const participantNames = new Set((tasks || []).map(t => t.responsible).filter(Boolean));

    // Resuelve emails via project_members (por nombre o por email manual).
    const { data: members } = await admin
      .from("project_members")
      .select("email, name, user_id")
      .eq("project_id", sprint.project_id);

    // Quien ya recibió esta retro no la vuelve a recibir. Las avisadas antes de
    // llevar esta lista no dicen a quién: se dan por avisados todos.
    const notificados = Array.isArray(period.metadata?.notificados) ? period.metadata.notificados : [];
    const sinLista = period.notifications_sent && !period.metadata?.notificados;
    const porAvisar = sinLista ? [] : [...new Set(
      (members || [])
        .filter(m => m.email && participantNames.has(m.name))
        .map(m => m.email.trim().toLowerCase())
    )].filter(email => !notificados.includes(email));
    const emails = porAvisar.slice(0, MAX_DESTINATARIOS);
    if (porAvisar.length > emails.length) {
      console.warn("[open-retro] hay más participantes que el tope por correo:", { sprint_id: sprintId, sin_avisar: porAvisar.length - emails.length });
    }

    let emailsSent = 0;
    if (emails.length > 0) {
      try {
        const { apiKey, from } = getResendConfig();
        const appUrl = `${getAppBaseUrl()}/app`;
        const closesAtLocal = new Date(closesAt).toLocaleDateString("es-CO", {
          day: "numeric", month: "long", year: "numeric",
        });
        const html = buildRetroEmailHtml({
          sprintName: nombreParaCorreo(sprint.name),
          projectName: `Proyecto #${sprint.project_id}`,
          closesAtLocal, appUrl,
        });

        const resp = await fetchWithTimeout("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
            // Si Resend entregó pero la respuesta se perdió, el reintento no duplica.
            "Idempotency-Key": `open-retro/${period.id}/${notificados.length}`,
          },
          body: JSON.stringify({
            from,
            to: emails,
            subject: `Retro pendiente · ${nombreParaCorreo(sprint.name)}`,
            html,
          }),
        });
        if (resp.ok) emailsSent = emails.length;
        else console.warn("[open-retro] Resend error:", await resp.text());
      } catch (e) {
        console.warn("[open-retro] No pude enviar correos:", e?.message);
      }
    }

    // Marca notifications_sent SOLO si de verdad salió algún correo. Antes se
    // marcaba siempre: si Resend fallaba, el período quedaba abierto con
    // notifications_sent=true y nadie volvía a intentarlo nunca (el cron no
    // reabre un período existente y una llamada manual responde "already
    // sent"). El equipo no se enteraba de la retro y el PO solo veía baja
    // participación. Si no había destinatarios, marcamos: no hay nada que
    // reintentar.
    const nadaQueNotificar = emails.length === 0;
    if (emailsSent > 0 || nadaQueNotificar) {
      const { error: markErr } = await admin.from("sprint_retro_periods")
        .update({
          notifications_sent: true,
          ...(sinLista ? {} : { metadata: { ...period.metadata, notificados: [...notificados, ...(emailsSent ? emails : [])] } }),
        })
        .eq("id", period.id);
      if (markErr) console.error("[open-retro] no se pudo marcar notifications_sent:", markErr.message);
    } else {
      console.error("[open-retro] envío fallido: se deja notifications_sent=false para reintentar", { period_id: period.id });
    }

    return res.status(200).json({
      ok: true,
      period_id: period.id,
      closes_at: closesAt,
      participants_count: participantNames.size,
      emails_sent: emailsSent,
    });
  } catch (err) {
    return handleApiError(err, res);
  }
}
