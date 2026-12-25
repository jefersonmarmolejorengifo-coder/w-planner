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
  getAuthenticatedUser,
  getBearerToken,
  handleApiError,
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

const getAppBaseUrl = () =>
  process.env.APP_BASE_URL ||
  (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "https://w-planner.vercel.app");

export default async function handler(req, res) {
  applyCors(req, res);
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  try {
    const { sprintId, trigger = "manual" } = req.body || {};
    if (!sprintId) return res.status(400).json({ error: "sprintId requerido" });

    // Autenticación: owner del proyecto via Bearer, O cron via X-Cron-Secret.
    const cronSecret = process.env.CRON_SECRET;
    const isInternal = cronSecret && req.headers["x-cron-secret"] === cronSecret;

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
    if (periodErr) return res.status(500).json({ error: periodErr.message });

    // Si ya se enviaron notificaciones para este período, no re-envía.
    if (period.notifications_sent && trigger !== "manual") {
      return res.status(200).json({ ok: true, period_id: period.id, info: "notifications already sent" });
    }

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

    const emails = [];
    (members || []).forEach(m => {
      if (m.email && participantNames.has(m.name)) emails.push(m.email);
    });

    let emailsSent = 0;
    if (emails.length > 0) {
      try {
        const { apiKey, from } = getResendConfig();
        const appUrl = `${getAppBaseUrl()}/app`;
        const closesAtLocal = new Date(closesAt).toLocaleDateString("es-CO", {
          day: "numeric", month: "long", year: "numeric",
        });
        const html = buildRetroEmailHtml({
          sprintName: sprint.name,
          projectName: `Proyecto #${sprint.project_id}`,
          closesAtLocal, appUrl,
        });

        const resp = await fetchWithTimeout("https://api.resend.com/emails", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            from,
            to: emails,
            subject: `Retro pendiente · ${sprint.name}`,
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
        .update({ notifications_sent: true })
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
