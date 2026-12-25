import {
  applyCors,
  assertProjectAccess,
  assertProjectCanUseIa,
  createAdminClient,
  createSupabase,
  enforceRateLimit,
  fetchWithTimeout,
  getAuthenticatedUser,
  getBearerToken,
  handleApiError,
  isDateOnly,
} from "./_auth.js";
import { getResendConfig, normalizeRecipients, sanitizeReportHtml, conPieIA } from "./_email.js";

const REPORT_TYPE_LABELS = {
  scrum: "Reporte Scrum",
  weekly_po: "Reporte Semanal",
  monthly_team: "Análisis Mensual del Equipo",
};

function htmlToPlainText(html) {
  if (!html) return "";
  return String(html)
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<\/div>/gi, "\n")
    .replace(/<\/li>/gi, "\n")
    .replace(/<\/h[1-6]>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Correos a los que el dueño puede enviar un reporte de este proyecto.
async function correosDelProyecto(admin, projectId, user) {
  const consultas = await Promise.all([
    admin.from("project_members").select("email").eq("project_id", projectId),
    admin.from("report_configs").select("recipients").eq("project_id", projectId),
    admin.from("email_config").select("emails").eq("project_id", projectId),
  ]);
  const fallida = consultas.find((c) => c.error);
  if (fallida) throw new Error("no se pudieron leer los destinatarios: " + fallida.error.message);
  const [miembros, configs, antiguas] = consultas.map((c) => c.data || []);
  const correos = [
    user.email,
    ...miembros.map((m) => m.email),
    ...configs.flatMap((c) => c.recipients || []),
    ...antiguas.flatMap((c) => (Array.isArray(c.emails) ? c.emails : [])),
  ];
  return new Set(correos.filter(Boolean).map((c) => String(c).trim().toLowerCase()));
}

export default async function handler(req, res) {
  applyCors(req, res);
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  try {
    const {
      emails, html, weekStart, weekEnd, projectId,
      reportType = "weekly_po",
      truncated = false,
    } = req.body || {};
    if (!isDateOnly(weekStart) || !isDateOnly(weekEnd) || weekStart > weekEnd) {
      return res.status(400).json({ error: "El periodo del reporte no es válido" });
    }
    if (!Object.hasOwn(REPORT_TYPE_LABELS, reportType)) {
      return res.status(400).json({ error: "Tipo de reporte desconocido" });
    }
    const token = getBearerToken(req);
    const user = await getAuthenticatedUser(token);
    const supabase = createSupabase(token);
    await assertProjectAccess(supabase, user, projectId, { ownerOnly: true });
    const admin = createAdminClient();
    if (!admin) return res.status(503).json({ error: "El envío de correos no está disponible. Intenta más tarde." });

    const recipients = normalizeRecipients(emails);
    const permitidos = await correosDelProyecto(admin, Number(projectId), user);
    const ajenos = recipients.filter((email) => !permitidos.has(email));
    if (ajenos.length) {
      return res.status(403).json({
        error: `Solo puedes enviar a miembros del proyecto o a correos guardados en la configuración de reportes. Guarda primero: ${ajenos.join(", ")}`,
      });
    }

    // Se envía siempre la copia que generó el servidor, no la del navegador. Modelo,
    // tokens y costo solo salen de ahí.
    const { data: generado, error: genErr } = await admin.from("uso_ia")
      .select("html, modelo, tokens_input, tokens_output, cost_usd, detalle")
      .eq("project_id", Number(projectId))
      .eq("clase", `informe:${reportType}`)
      .eq("estado", "ok")
      .eq("periodo_inicio", weekStart)
      .eq("periodo_fin", weekEnd)
      .not("html", "is", null)
      .order("id", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (genErr) {
      console.error("[send-report] no se pudo leer la copia del servidor:", genErr.message);
      return res.status(503).json({ error: "No pudimos preparar el informe. Intenta de nuevo en unos minutos." });
    }

    const safeHtml = conPieIA(sanitizeReportHtml(generado?.html?.trim() || html));
    // TRANSICIÓN: sin copia solo puede venir de una pestaña que generó el informe con
    // la versión anterior. Se acepta el HTML del navegador, saneado y con plan. Pasados
    // unos días del despliegue: responder aquí 409 y quitar `html` del cuerpo.
    if (!generado) {
      console.warn("[send-report] sin copia del servidor; se usa la del navegador:", { project_id: Number(projectId), reportType });
      await assertProjectCanUseIa(admin, projectId);
    }
    const { apiKey, from } = getResendConfig();

    // Lo último antes de enviar: un intento mal formado no gasta el cupo del día.
    await enforceRateLimit(admin, { key: `send-report:${user.id}`, max: 20, windowSeconds: 86400, estricto: true });

    const subject = `${REPORT_TYPE_LABELS[reportType]} Productivity-Plus · ${weekStart} al ${weekEnd}`;

    const response = await fetchWithTimeout("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        from,
        to: recipients,
        subject,
        html: safeHtml,
      }),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.error) {
      console.error("[send-report] Resend:", response.status, JSON.stringify(data.error || data));
      return res.status(502).json({ error: "No se pudo enviar el correo. Intenta de nuevo en unos minutos." });
    }

    // Persistir en report_history para que el reporte mensual pueda comparar
    // contra meses anteriores. Usamos service_role porque la tabla bloquea
    // INSERTs a roles authenticated por diseño.
    try {
      const { error: histErr } = await admin.from("report_history").insert({
        project_id: projectId,
        report_type: reportType,
        period_start: weekStart,
        period_end: weekEnd,
        status: (generado ? generado.detalle === "truncado" : truncated) ? "truncated" : "sent",
        recipients,
        plain_text: htmlToPlainText(safeHtml),
        html: safeHtml,
        model_used: generado?.modelo ?? null,
        tokens_input: generado?.tokens_input ?? null,
        tokens_output: generado?.tokens_output ?? null,
        cost_usd: generado?.cost_usd ?? null,
      });
      if (histErr) console.error("[send-report] el reporte se envió pero no se archivó:", histErr.message);
    } catch (archiveErr) {
      // No bloquees el envío si el archivo falla; solo log.
      console.warn("[send-report] No pude archivar el reporte:", archiveErr?.message);
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    return handleApiError(err, res);
  }
}
