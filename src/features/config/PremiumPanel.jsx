import { useState, useEffect, useRef } from "react";
import { supabase } from "../../supabaseClient";
import { getAuthJsonHeaders } from "../../lib/authHeaders";
import { useConfirm } from "../../ui/ConfirmDialog";

const DIA_MS = 86_400_000;
const COLOMBIA_MS = 5 * 3_600_000; // UTC-5 fijo

// Último día pagado, para mostrarlo. Las 00:00 UTC exactas son una fecha sin hora
// (así la guardaba el Hub) y se leen por ese día; el resto, por su día en Colombia.
const fechaLarga = (instante) => {
  const d = new Date(instante);
  return d.toLocaleDateString("es-CO", {
    day: "numeric", month: "long", year: "numeric",
    timeZone: d.getTime() % DIA_MS === 0 ? "UTC" : "America/Bogota",
  });
};

// Suscripciones de Mercado Pago que ya no dan el plan y no consta que estén
// canceladas (api/mp-webhook.js). 'anterior' es la de antes de una compra a medias.
const suscripcionesPendientes = (plan) =>
  Object.entries(plan?.metadata?.mp_retiradas || {})
    .filter(([, estado]) => estado === "falta" || estado === "desconocida")
    .map(([id]) => id);

// Qué decirle a quien pausó o canceló y conserva días pagados. null si no aplica.
const avisoDeBaja = (plan, otraCobra) => {
  if (plan?.status !== "cancelled" || !plan.current_period_end) return null;
  const hasta = fechaLarga(plan.current_period_end);
  if (plan.metadata?.baja === "pausa") {
    return `Tu plan está en pausa: lo conservas hasta el ${hasta}.${otraCobra ? "" : " No se te cobrará."}`;
  }
  if (plan.metadata?.baja === "reembolso") return `Conservas tu plan hasta el ${hasta}.`;
  return `Cancelaste tu plan: lo conservas hasta el ${hasta}.`;
};

// ¿El plan da acceso hoy? Misma regla que plan_vigente en la base (20261222140000).
const cierreDelDia = (ms) =>
  Math.floor((ms % DIA_MS === 0 ? ms : ms - COLOMBIA_MS) / DIA_MS) * DIA_MS + DIA_MS + COLOMBIA_MS;
const finDe = (p) => {
  if (p.status === "active" && (p.metadata?.grant === "comp" || !p.current_period_end)) return Infinity;
  const fechas = p.current_period_end ? [Date.parse(p.current_period_end)] : [];
  if (p.last_payment_at && p.metadata?.provider !== "wompi-hub") {
    const d = new Date(p.last_payment_at);
    d.setUTCMonth(d.getUTCMonth() + 1);
    fechas.push(d.getTime());
  }
  return Math.max(...fechas.map(cierreDelDia));
};
const daAcceso = (p) => {
  if (p?.status !== "active" && !(p?.status === "cancelled" && p.tier !== "free")) return false;
  return finDe(p) + (p.status === "active" ? 7 * DIA_MS : 0) > Date.now();
};

// El plan que el cliente tiene de verdad. La base decide cuál es (`tier`, de
// plan_actual): la fila, el de Mercado Pago que quedó debajo (mp_debajo) o el del Hub.
// Entre iguales, el que vence más tarde. Una cortesía manda sobre los demás.
const planDelCliente = (fila, tier) => {
  if (!fila || !tier) return fila;
  const m = fila.metadata || {};
  const esElVigente = (p) => p?.tier === tier && daAcceso(p);
  if (m.grant === "comp" && esElVigente(fila)) return fila;

  const deMp = (d) => {
    // La devuelta sigue autorizada en Mercado Pago: puede volver a cobrar.
    const otra = fila.status === "past_due" && fila.mp_preapproval_id !== d.mp_preapproval_id
      && m.mp_retiradas?.[fila.mp_preapproval_id] !== "cancelada" ? { [fila.mp_preapproval_id]: "falta" } : {};
    // Si la fila es del Hub, su suscripción se sigue nombrando.
    const hubFila = m.provider === "wompi-hub" ? { hub_debajo: { status: fila.status, baja: m.baja } } : {};
    return { ...d, metadata: { ...hubFila, mp_intentos: m.mp_intentos, mp_pendiente: m.mp_pendiente, ...d.metadata, mp_retiradas: { ...m.mp_retiradas, ...otra } } };
  };
  const hub = m.hub_debajo?.tier === tier ? m.hub_debajo : null;
  // El plan del Hub, conservando lo que se sabe de la suscripción de Mercado Pago.
  const delHub = {
    tier, status: hub?.status ?? "active", current_period_end: hub?.current_period_end ?? null,
    mp_preapproval_id: fila.status === "pending" || m.grant === "comp" ? null : fila.mp_preapproval_id,
    metadata: {
      mp_pendiente: m.mp_pendiente, mp_retiradas: m.mp_retiradas, provider: "wompi-hub", baja: hub?.baja,
      mp_debajo: m.provider === "wompi-hub" ? m.mp_debajo : { metadata: { baja: m.baja } },
    },
  };

  const candidatos = esElVigente(fila) ? [fila] : [];
  for (let d = m.mp_debajo; d; d = d.metadata?.mp_debajo) if (esElVigente(d)) candidatos.push(deMp(d));
  if (hub && esElVigente({ ...hub, metadata: {} })) candidatos.push(delHub);
  // Sin candidato: el vigente es un plan del Hub que la fila no resume.
  return candidatos.sort((a, b) => finDe(b) - finDe(a))[0] ?? delHub;
};

// ¿Puede volver a cobrar la suscripción de Mercado Pago de este plan? Salvo que
// conste cancelada, sí. Un pago que nunca se autorizó no cuenta.
const mpPuedeCobrar = (p) => {
  const m = p?.metadata || {};
  return !!p?.mp_preapproval_id && m.provider !== "wompi-hub" && m.grant !== "comp"
    && p.status !== "pending" && m.mp_retiradas?.[p.mp_preapproval_id] !== "cancelada"
    && m.baja !== "cancelacion" && !(p.status === "cancelled" && !m.baja);
};

// Qué suscripciones siguen vivas según el servidor. Un campo sin comprobar queda
// null o ausente y la pantalla decide con la fila.
const consultarVivas = async () => {
  try {
    const headers = await getAuthJsonHeaders();
    const res = await fetch("/api/subscription-portal", { headers, signal: AbortSignal.timeout(8000) });
    return await res.json();
  } catch {
    return {};
  }
};

// Dos cards: (1) estado de suscripción del usuario actual + botón upgrade,
// y (2) toggle "Activar IA en este proyecto" si el usuario es owner. El
// toggle llama a la RPC set_project_ia_enabled que valida capacidad del tier.
// Extraído del monolito (H-002). Sin projectId muestra solo la suscripción (AceptacionScreen y
// ProjectLandingScreen).
export default function PremiumPanel({ projectId }) {
  const confirm = useConfirm();
  const [plan, setPlan] = useState(null); // fila propia de users_premium
  const [portalMsg, setPortalMsg] = useState("");
  const [pagoEnCamino, setPagoEnCamino] = useState(false);
  const [capacity, setCapacity] = useState(null);
  const [project, setProject] = useState(null);
  const [authUser, setAuthUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [portalBusy, setPortalBusy] = useState(false);
  const [portalErr, setPortalErr] = useState("");
  const [faltaHub, setFaltaHub] = useState(false);
  const [vivas, setVivas] = useState({}); // mp_viva / hub_viva del servidor
  const [filaIlegible, setFilaIlegible] = useState(false); // no se pudo leer users_premium
  // Si la cuenta cambió a mitad (App se monta de nuevo), no se abre su panel ni se cancela
  // con la sesión de quien entró.
  const montadoRef = useRef(false);
  useEffect(() => {
    montadoRef.current = true;
    return () => { montadoRef.current = false; };
  }, []);

  // Abre el panel central de Soft a Tu Medida (Hub) con un link firmado. La
  // firma la hace el servidor (/api/subscription-portal) con el email del JWT;
  // acá solo pedimos la URL ya firmada y navegamos a ella.
  const abrirPortal = async () => {
    setPortalBusy(true);
    setPortalErr("");
    try {
      const headers = await getAuthJsonHeaders();
      const res = await fetch("/api/subscription-portal", { headers });
      const data = await res.json().catch(() => ({}));
      if (!montadoRef.current) return;
      if (!res.ok || !data.url) {
        throw new Error(data.error || "No pudimos abrir el panel de gestión.");
      }
      window.location.assign(data.url);
    } catch (e) {
      setPortalErr(e instanceof Error ? e.message : "Error inesperado.");
      setPortalBusy(false);
    }
  };

  // Cancela aquí mismo todas las suscripciones de Mercado Pago. Si alguna no se
  // puede, el servidor dice cuál falta y la vía que sí funciona. La del Hub, si la
  // hay, se cancela en su panel.
  const cancelarMercadoPago = async () => {
    const seguro = await confirm(
      "Cancelaremos tu suscripción en Mercado Pago. Conservas tu plan hasta el final del periodo que ya pagaste.",
      { title: "Cancelar mi plan", confirmText: "Sí, cancelar", cancelText: "Volver", danger: true },
    );
    if (!seguro || !montadoRef.current) return;
    setPortalBusy(true);
    setPortalErr("");
    setPortalMsg("");
    try {
      const headers = await getAuthJsonHeaders();
      const res = await fetch("/api/subscription-portal", { method: "POST", headers });
      const data = await res.json().catch(() => ({}));
      setFaltaHub(!!data.faltan?.some((f) => f.via === "hub"));
      if (!res.ok) throw new Error(data.error || "No pudimos cancelar tu plan. Intenta de nuevo.");
      setPortalMsg(data.cancelado
        ? "Listo: cancelamos tu suscripción en Mercado Pago. No se te volverá a cobrar."
        : "Cancelamos tu suscripción en Mercado Pago. Falta la de Soft a Tu Medida, que sigue activa: cancélala desde su panel.");
    } catch (e) {
      setPortalErr(e instanceof Error ? e.message : "Error inesperado.");
    }
    await load(); // también si falló: alguna pudo quedar cancelada
    setPortalBusy(false);
  };

  const load = async () => {
    const { data: { user } } = await supabase.auth.getUser();
    setAuthUser(user);
    if (!user) { setLoading(false); return; }

    const [{ data: cap }, { data: proj }, { data: fila, error: filaError }, suscripciones] = await Promise.all([
      supabase.rpc("user_ia_capacity").single(),
      projectId ? supabase.from("projects").select("id, owner_id, name, ia_enabled").eq("id", projectId).maybeSingle() : {},
      supabase.from("users_premium").select("tier, status, current_period_end, last_payment_at, mp_preapproval_id, metadata").eq("user_id", user.id).maybeSingle(),
      consultarVivas(),
    ]);
    setVivas(suscripciones || {});
    setFilaIlegible(!!filaError);
    setPlan(planDelCliente(fila, cap?.tier !== "free" && cap?.status === "active" ? cap.tier : null) || null);
    // El primer pago de una autorización se espera 24 horas.
    setPagoEnCamino(Date.now() - Date.parse(fila?.metadata?.mp_pendiente?.autorizado_en ?? "") < DIA_MS);
    setCapacity(cap || null);
    setProject(proj || null);
    setLoading(false);
  };

  useEffect(() => {
    // Lint react-hooks/set-state-in-effect: hacemos setState dentro del async
    // function (no en el body síncrono del effect), eso pasa.
    let cancelled = false;
    (async () => {
      if (cancelled) return;
      await load();
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  const toggleIa = async (next) => {
    setBusy(true);
    setMsg(next ? "Activando IA en el proyecto…" : "Desactivando IA…");
    const { error } = await supabase.rpc("set_project_ia_enabled", { p_project_id: projectId, p_enabled: next });
    setBusy(false);
    if (error) {
      setMsg("⚠ " + error.message);
      return;
    }
    setMsg(next ? "✓ IA activa en este proyecto" : "✓ IA desactivada");
    setTimeout(() => setMsg(""), 3000);
    await load();
  };

  if (loading) {
    return <div style={{ padding: 12, color: "#888", fontSize: 13 }}>Cargando estado premium…</div>;
  }
  const reintentar = async () => {
    setBusy(true);
    await load();
    setBusy(false);
  };

  // Sin capacity no se sabe qué plan hay, pero cancelar sigue siendo posible.
  const isOwner = !!project && project.owner_id === authUser?.id;
  const tier = capacity?.tier;
  const status = capacity?.status;
  const isPaid = !!capacity && tier !== "free" && status === "active";
  // Sin la fila, por dónde paga solo lo dice el servidor.
  const porMercadoPago = filaIlegible ? vivas.mp_viva === true && vivas.hub_viva === false
    : !!plan?.mp_preapproval_id && plan.metadata?.provider !== "wompi-hub" && plan.metadata?.grant !== "comp";
  const porHub = isPaid && !porMercadoPago && !(filaIlegible && vivas.hub_viva === false);
  const pendientesMp = suscripcionesPendientes(plan);
  // Una suscripción de Mercado Pago debajo de un plan de otra vía sigue cobrando.
  const mpDebajo = !!plan?.mp_preapproval_id && !porMercadoPago
    && plan.metadata?.mp_retiradas?.[plan.mp_preapproval_id] !== "cancelada"
    && plan.metadata?.mp_debajo?.metadata?.baja !== "cancelacion";
  // Abrir un pago y no autorizarlo no es una suscripción: ahí no hay qué cancelar.
  const compraViva = !!plan?.metadata?.mp_pendiente?.autorizado_en
    || (plan?.status === "pending" && Object.values(plan.metadata?.mp_retiradas || {}).includes("anterior"));
  // Manda lo que diga el servidor; si no lo pudo comprobar, la fila.
  const mpViva = vivas.mp_viva ?? (mpPuedeCobrar(plan) || compraViva || mpDebajo || pendientesMp.length > 0);
  const esDelHub = plan?.metadata?.provider === "wompi-hub";
  const hubViva = vivas.hub_viva ?? (plan?.metadata?.hub_debajo
    ? plan.metadata.hub_debajo.baja !== "cancelacion"
    : esDelHub && !isPaid && plan.metadata.baja !== "cancelacion");
  // Lo que puede cobrar además del plan que se muestra (o sin ningún plan vigente).
  const otroMp = mpViva && !pendientesMp.length
    && !(isPaid && porMercadoPago && plan?.metadata?.baja !== "cancelacion");
  const otroHub = hubViva && !porHub;
  // Sin plan (o sin su fila) ni respuesta del servidor no se afirma nada, pero el botón queda.
  const mpSinSaber = (!capacity || filaIlegible) && vivas.mp_viva == null;
  const hubSinSaber = (!capacity || filaIlegible) && vivas.hub_viva == null;
  const sinSaber = mpSinSaber || hubSinSaber;
  const avisoBaja = avisoDeBaja(plan, otroMp || otroHub || pendientesMp.length > 0);
  const tienes = isPaid ? "Además tienes" : "Tienes";
  const estiloBoton = {
    display: "inline-flex", alignItems: "center", gap: 8,
    background: isPaid ? "rgba(255,255,255,0.15)" : "#fff", color: isPaid ? "#fff" : "#542c9c",
    border: isPaid ? "1px solid rgba(255,255,255,0.35)" : "1px solid #542c9c", borderRadius: 8,
    padding: "8px 14px", fontSize: 13, fontWeight: 600,
    cursor: portalBusy ? "default" : "pointer", opacity: portalBusy ? 0.7 : 1,
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {/* Card 1: Estado de la suscripción del usuario */}
      <div style={{
        background: isPaid ? "linear-gradient(135deg, #2d2d54 0%, #542c9c 100%)" : "#fff",
        color: isPaid ? "#fff" : "#333",
        borderRadius: 14, padding: 18,
        border: isPaid ? "none" : "1px solid #f0e8d6",
        boxShadow: isPaid ? "0 8px 24px rgba(84,44,156,0.25)" : "0 2px 8px rgba(0,0,0,0.05)",
      }}>
        {!capacity ? (
          <div style={{ fontSize: 13 }}>
            <p role="alert" style={{ margin: "0 0 10px" }}>
              No pudimos consultar tu plan. Intenta de nuevo en un momento.
              {(mpViva || otroHub || sinSaber) && " Si tienes una suscripción, puedes cancelarla desde aquí."}
            </p>
            <button type="button" onClick={reintentar} disabled={busy || portalBusy} style={estiloBoton}>
              {busy ? "Consultando…" : "Reintentar"}
            </button>
          </div>
        ) : (
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10 }}>
          <div style={{ fontSize: 22 }}>{isPaid ? "💎" : "🆓"}</div>
          <div style={{ flex: 1 }}>
            <div style={{ fontSize: 15, fontWeight: 700 }}>Plan {capacity.display_name}</div>
            <div style={{ fontSize: 12, opacity: 0.85 }}>
              Estado: <b>{{ active: "activo", past_due: "pago pendiente", pending: "pendiente", cancelled: "cancelado", free: "gratis" }[status] ?? status}</b> · IA: <b>{capacity.ia_current}/{capacity.ia_max}</b> proyectos · Total: <b>{capacity.total_current}/{capacity.total_max}</b>
            </div>
          </div>
        </div>
        )}

        {pagoEnCamino && (
          <div role="status" style={{ fontSize: 13, marginTop: 12 }}>
            Mercado Pago está confirmando tu pago. Tu plan se activa solo cuando llegue; no hace falta que compres otra vez.
          </div>
        )}

        {capacity && !isPaid && !pagoEnCamino && projectId && (
          <div style={{ fontSize: 13, color: "#666", marginTop: 12 }}>
            Activa un plan Pro para habilitar la IA en tus tableros. Usa el botón <b>✨ Planes</b> en la barra superior para ver y elegir tu plan.
          </div>
        )}

        {(isPaid || mpViva || otroHub || portalMsg || portalErr || sinSaber) && (
          <div style={{ marginTop: 12 }}>
            {capacity && sinSaber && (
              <div role="status" style={{ fontSize: 12, marginBottom: 10 }}>
                No pudimos comprobar por dónde pagas. Si tienes una suscripción, puedes cancelarla desde aquí.
              </div>
            )}
            {isPaid && !sinSaber && (
              <div style={{ fontSize: 12, opacity: 0.9, marginBottom: 10 }}>
                {avisoBaja || (porMercadoPago ? "Suscripción activa. La pagas por Mercado Pago."
                  : porHub ? "Suscripción activa. Gestiona o cancela tu plan desde el panel de Soft a Tu Medida."
                    : "Tu plan está activo.")}
              </div>
            )}
            {pendientesMp.length > 0 && (
              <div role="status" style={{ fontSize: 12, marginBottom: 10 }}>
                {pendientesMp.length === 1
                  ? `Otra suscripción tuya en Mercado Pago (número ${pendientesMp[0]}) no está cancelada y puede volver a cobrarte.`
                  : `Otras suscripciones tuyas en Mercado Pago (números ${pendientesMp.join(", ")}) no están canceladas y pueden volver a cobrarte.`}
              </div>
            )}
            {otroMp && !pagoEnCamino && (
              <div style={{ fontSize: 12, marginBottom: 10 }}>
                {tienes} una suscripción en Mercado Pago que puede seguir cobrándote.
              </div>
            )}
            {otroHub && (
              <div style={{ fontSize: 12, marginBottom: 10 }}>
                {plan?.metadata?.hub_debajo?.baja === "pausa"
                  ? `${tienes} una suscripción en pausa en Soft a Tu Medida: si la reactivas, volverá a cobrarte.`
                  : `${tienes} una suscripción de Soft a Tu Medida que puede seguir cobrándote: cancélala desde su panel.`}
              </div>
            )}
            {portalMsg && <div role="status" style={{ fontSize: 12, marginBottom: 8 }}>{portalMsg}</div>}
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              {(mpViva || mpSinSaber) && (
                <button type="button" onClick={cancelarMercadoPago} disabled={portalBusy} style={estiloBoton}>
                  {portalBusy ? "Cancelando…" : isPaid && !porMercadoPago ? "Cancelar la de Mercado Pago" : "Cancelar mi plan"}
                </button>
              )}
              {(porHub || faltaHub || otroHub || hubSinSaber) && (
                <button type="button" onClick={abrirPortal} disabled={portalBusy} style={estiloBoton}>
                  {portalBusy ? "Abriendo…" : "Gestionar o cancelar mi plan"}
                  {!portalBusy && <span aria-hidden="true">↗</span>}
                </button>
              )}
            </div>
            {portalErr && (
              <div role="alert" style={{ fontSize: 12, color: isPaid ? "#ffd7d7" : "#c0392b", marginTop: 8 }}>{portalErr}</div>
            )}
          </div>
        )}
      </div>

      {/* Card 2: Toggle IA en este proyecto (solo owner) */}
      {capacity && isOwner && (
        <div style={{ background: "#fff", borderRadius: 14, padding: 18, boxShadow: "0 2px 8px rgba(0,0,0,0.05)", border: "1px solid #e8e0f4" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <div style={{ fontSize: 22 }}>🤖</div>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 14, fontWeight: 700, color: "#333" }}>IA en este proyecto</div>
              <div style={{ fontSize: 12, color: "#777", marginTop: 2 }}>
                {project?.ia_enabled
                  ? "Activa. Puedes generar reportes IA a mano y usar el chat según tu plan."
                  : "Inactiva. No se generan reportes IA, tampoco los programados, ni se puede usar el chat. Los programados que dejes activos vuelven a salir si la activas de nuevo."}
              </div>
            </div>
            <button
              onClick={() => toggleIa(!project?.ia_enabled)}
              disabled={busy}
              style={{
                background: project?.ia_enabled
                  ? "linear-gradient(135deg, #27ae60, #2ecc71)"
                  : capacity.can_enable_more
                    ? "linear-gradient(135deg, #ef7218, #f5a623)"
                    : "#bbb",
                color: "#fff", border: "none", borderRadius: 8, padding: "10px 18px",
                cursor: busy ? "not-allowed" : "pointer",
                fontSize: 13, fontWeight: 700,
                boxShadow: "0 3px 12px rgba(0,0,0,0.15)",
              }}>
              {project?.ia_enabled ? "Desactivar" : capacity.can_enable_more ? "Activar IA" : "Sin capacidad"}
            </button>
          </div>
          {!project?.ia_enabled && !capacity.can_enable_more && (
            <div style={{ marginTop: 10, fontSize: 12, color: "#c0392b", padding: 10, background: "#fde8e8", borderRadius: 6 }}>
              {tier === "free"
                ? "El plan Gratis no incluye IA. Sube a Pro Solo o superior."
                : status !== "active"
                  ? `Tu suscripción no está activa (status: ${status}).`
                  : `Llegaste al límite de ${capacity.ia_max} proyectos con IA del plan ${capacity.display_name}. Desactiva IA en otro proyecto o sube de tier.`}
            </div>
          )}
        </div>
      )}

      {msg && (
        <div style={{ fontSize: 13, padding: 10, borderRadius: 6, background: msg.startsWith("Error") || msg.startsWith("⚠") ? "#fde8e8" : "#e8f8ee", color: msg.startsWith("Error") || msg.startsWith("⚠") ? "#c0392b" : "#27ae60" }}>
          {msg}
        </div>
      )}
    </div>
  );
}
