import { useState, useEffect, lazy, Suspense } from "react";
import { supabase } from '../../supabaseClient';
import { getAuthJsonHeaders } from '../../lib/authHeaders';
import { getReferralCode } from '../../hooks/useReferralCapture';
import { useToast } from '../../ui/Toast';
import { wompiActivo } from '../../plans';
import { tomarSesion } from '../../lib/sesion';

const PlanSelectionModal = lazy(() => import('./PlanSelectionModal'));

// Caché a nivel de módulo del tier (A28). El RPC user_ia_capacity se resolvía en
// CADA apertura del modal y en cada instancia montada (header + landing). El tier
// es estable dentro de la sesión: cambiarlo navega a la pasarela (window.location
// .assign) y el retorno recarga la página, reseteando este módulo. Cacheamos la
// promesa para no repetir el RPC en cada apertura, y de quién es: otra cuenta
// que entre en el mismo navegador no hereda el plan de la anterior.
let _tierPromise = null;
let _tierCuenta;
const fetchTier = (cuenta) => {
  if (!_tierPromise || _tierCuenta !== cuenta) {
    _tierCuenta = cuenta;
    _tierPromise = supabase.rpc("user_ia_capacity").single().then(({ data }) => data?.tier || "free");
  }
  return _tierPromise;
};

// Lanzador reutilizable de la pantalla de selección de planes + checkout
// (Wompi por defecto, Mercado Pago de respaldo). Se usa en el header (junto a notificaciones) y en el landing
// (antes de crear un tablero). Encapsula el estado del modal, el tier actual y
// el disparo del pago, para que la compra viva fuera de Configuración.
export default function PlansLauncher({ variant = "header", cuenta }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [currentTier, setCurrentTier] = useState("free");
  const [busy, setBusy] = useState(false);
  const [reintento, setReintento] = useState(null); // tier cuyo pago no se pudo abrir

  useEffect(() => {
    let cancelled = false;
    fetchTier(cuenta).then((tier) => { if (!cancelled) setCurrentTier(tier); });
    return () => { cancelled = true; };
  }, [open, cuenta]);

  // Mapeo de tiers internos a los slugs que maneja el checkout del Hub (Wompi).
  const WOMPI_PLAN_MAP = { pro_solo: 'pro', pro_team: 'proteam', pro_power: 'propower' };

  // Si Wompi falla no se cae a Mercado Pago: habría dos enlaces pagables.
  const wompiOn = wompiActivo(import.meta.env);

  // Si entretanto entró otra cuenta en este navegador, no se le abre el pago de la anterior.
  const esOtra = (user) => !!cuenta && !!user && user.id !== cuenta;
  // Tampoco si la sesión se cerró. Sin usuario no se sabe si se cerró o falló la red:
  // no se navega y se ofrece reintentar.
  const exigirSesion = (user) => {
    if (cuenta && !user) throw new Error('no pudimos comprobar tu sesión. Intenta de nuevo.');
  };

  const subscribe = async (tier) => {
    setBusy(true);
    setReintento(null);
    const sigue = tomarSesion();

    if (wompiOn) {
      try {
        const hubPlan = WOMPI_PLAN_MAP[tier];
        if (!hubPlan) {
          // Tier desconocido: defensa ante slugs futuros no mapeados aún.
          throw new Error(`Plan "${tier}" no está disponible en el nuevo checkout.`);
        }

        // Con una suscripción viva en Mercado Pago no se abre el pago del Hub:
        // pagaría dos veces. Solo un 200 con `false` lo permite: un 503 dice que al
        // servidor le falta la configuración del Hub y el cobro no activaría el plan.
        const res = await fetch('/api/subscription-portal', { headers: await getAuthJsonHeaders(), signal: AbortSignal.timeout(8000) });
        const { mp_viva, falta_aceptar: faltaAceptar } = [200, 403].includes(res.status) ? await res.json() : {};
        // Quien entró sin aceptar los textos (ya no renueva) puede usar lo que pagó, no comprar.
        if (faltaAceptar !== undefined) {
          if (faltaAceptar !== true) setReintento(tier);
          setBusy(false);
          toast(faltaAceptar === true
            ? 'Para comprar un plan primero acepta los textos vigentes: toca «Leer y aceptar» o recarga la página.'
            : 'No pudimos comprobar tu aceptación de los textos, así que no abrimos el pago. Intenta de nuevo.', { type: 'error', fijo: faltaAceptar === true });
          return;
        }
        if (res.status !== 200 || mp_viva !== false) {
          if (mp_viva !== true) {
            console.error('[PlansLauncher] no se pudo comprobar la suscripción de Mercado Pago; no se abre el pago. Estado:', res.status);
            setReintento(tier);
          }
          setBusy(false);
          toast(mp_viva === true
            ? 'Ya tienes una suscripción por Mercado Pago. Primero cancélala desde tu plan: en la pantalla de tus proyectos (botón ↩ si estás en un tablero), toca «Ver o cancelar mi plan». Luego vuelve a comprar.'
            : 'No pudimos comprobar tus suscripciones, así que no abrimos el pago. Intenta de nuevo.', { type: 'error', fijo: mp_viva === true });
          return;
        }

        // Seguridad M-3: validamos el host antes de usarlo para construir la URL
        // de pago. Si VITE_HUB_CHECKOUT_BASE contiene un host fuera del dominio
        // softatumedida.com (por config incorrecta o variable comprometida), caemos
        // al default conocido. Así una var de entorno adulterada no puede redirigir
        // el pago a un host adversarial.
        const rawBase = import.meta.env.VITE_HUB_CHECKOUT_BASE || '';
        let HUB = 'https://panel.softatumedida.com';
        if (rawBase) {
          try {
            const parsedHost = new URL(rawBase).hostname;
            if (parsedHost === 'panel.softatumedida.com' || parsedHost.endsWith('.softatumedida.com')) {
              HUB = rawBase;
            }
          } catch {
            // URL inválida: se mantiene el default seguro
          }
        }

        // ui-ux #2: marcamos el procesador en el redirect para que BillingReturnOverlay
        // pueda mostrar la marca correcta (Wompi vs Mercado Pago) sin usar el valor
        // crudo del param en ninguna decisión de lógica/autorización.
        const redirect = `${window.location.origin}/app?billing=return&via=wompi`;

        // Email del usuario autenticado. Si la sesión no tiene email (caso
        // improbable en producción, ya que se necesita cuenta para llegar aquí),
        // el checkout del Hub pedirá el email al usuario directamente.
        const { data: userData } = await supabase.auth.getUser();
        if (!sigue() || esOtra(userData?.user)) return;
        exigirSesion(userData?.user);
        const email = userData?.user?.email || null;

        // Construir los query params. `ref` se omite si no hay código de afiliado
        // para no enviar `ref=` vacío al Hub (podría confundirse con un código nulo).
        const params = new URLSearchParams();
        const refCode = getReferralCode();
        if (refCode) params.set('ref', refCode);
        if (email) params.set('email', email);
        params.set('redirect', redirect);

        const qs = params.toString();
        const url = `${HUB}/checkout/w-planner/${encodeURIComponent(hubPlan)}${qs ? '?' + qs : ''}`;
        window.location.assign(url);
        // No hacer setBusy(false): la página va a navegar; dejarlo en true evita
        // un doble-clic entre el assign y la navegación real del browser.
      } catch (err) {
        console.error('[PlansLauncher] no se pudo iniciar el pago por Wompi:', err?.message);
        setBusy(false);
        // ui-ux #5: distinguimos el error controlado (tier desconocido, empieza con
        // 'Plan "') del error de red/fetch para no exponer mensajes técnicos crudos.
        const sinPlan = err.message.startsWith('Plan "');
        if (!sinPlan) setReintento(tier);
        const userMsg = sinPlan
          ? err.message
          : "No se pudo iniciar el pago. Revisa tu conexión e intenta de nuevo.";
        toast(userMsg, { type: 'error' });
      }
      return;
    }

    // ── Respaldo Mercado Pago (VITE_WOMPI_CHECKOUT_ENABLED=false) ─────────────
    // No se modifica el comportamiento. Solo se alinea el texto del toast (ui-ux #5):
    // errores controlados (respuesta de API) se muestran tal cual; errores de red/fetch
    // se reemplazan por un mensaje amigable sin exponer detalles técnicos crudos.
    try {
      const headers = await getAuthJsonHeaders();
      const res = await fetch("/api/mp-subscribe", { method: "POST", headers, body: JSON.stringify({ tier, referral_code: getReferralCode() }) });
      const data = await res.json();
      if (!res.ok || !data.init_point) throw new Error(data.error || `HTTP ${res.status}`);
      if (cuenta) {
        const { data: userData } = await supabase.auth.getUser();
        if (!sigue() || esOtra(userData?.user)) return;
        exigirSesion(userData?.user);
      }
      window.location.assign(data.init_point);
    } catch (err) {
      setBusy(false);
      // ui-ux #5: si el error viene del servidor (data.error) tiene texto controlado;
      // si es "Failed to fetch" u otro error de red, mostramos mensaje genérico.
      const isControlled = err.message && !err.message.startsWith('Failed to') && !err.message.startsWith('NetworkError') && !err.message.startsWith('Load failed');
      const userMsg = isControlled
        ? "No se pudo iniciar el pago: " + err.message
        : "No se pudo iniciar el pago. Revisa tu conexión e intenta de nuevo.";
      toast(userMsg, { type: 'error' });
    }
  };

  const trigger = variant === "landing" ? (
    <button onClick={() => setOpen(true)} style={{
      width: "100%", background: "linear-gradient(135deg, #ec6c04, #149cac)", color: "#fff",
      border: "none", borderRadius: 12, padding: "14px 18px", cursor: "pointer",
      fontSize: 14, fontWeight: 700, boxShadow: "0 6px 18px rgba(236,108,4,0.3)",
      display: "flex", alignItems: "center", justifyContent: "center", gap: 8, fontFamily: "inherit",
    }}>
      ✨ Ver planes y desbloquear la IA
    </button>
  ) : variant === "icon" ? (
    <button onClick={() => setOpen(true)} aria-label="Planes" title="Ver planes y mejorar" style={{
      background: "linear-gradient(135deg, #ec6c04, #f5a623)", color: "#fff",
      border: "none", borderRadius: 6, padding: "6px 10px", cursor: "pointer",
      fontSize: 14, fontWeight: 700, lineHeight: 1, boxShadow: "0 2px 10px rgba(236,108,4,0.35)",
      display: "flex", alignItems: "center", justifyContent: "center", fontFamily: "inherit",
      minHeight: 40, minWidth: 40,
    }}>✨</button>
  ) : (
    <button onClick={() => setOpen(true)} title="Ver planes y mejorar" style={{
      background: "linear-gradient(135deg, #ec6c04, #f5a623)", color: "#fff",
      border: "none", borderRadius: 6, padding: "6px 12px", cursor: "pointer",
      fontSize: 12, fontWeight: 700, lineHeight: 1, boxShadow: "0 2px 10px rgba(236,108,4,0.35)",
      display: "flex", alignItems: "center", gap: 5, fontFamily: "inherit",
    }}>
      ✨ Planes
    </button>
  );

  const referralCode = getReferralCode();

  return (
    <>
      {trigger}
      {reintento && (
        <div role="group" aria-label="Pago no abierto" style={{
          position: "fixed", top: 16, left: "50%", transform: "translateX(-50%)", zIndex: 100001,
          display: "flex", alignItems: "center", gap: 10, width: "max-content", maxWidth: "calc(100vw - 32px)",
          background: "#fff", color: "#1f2a37", border: "1px solid #c5ced8", borderRadius: 10,
          padding: "10px 14px", fontSize: 13, boxShadow: "0 4px 18px rgba(0,0,0,0.22)",
        }}>
          <span>No abrimos el pago.</span>
          <button onClick={() => subscribe(reintento)} style={{
            background: "#0f6a76", color: "#fff", border: "none", borderRadius: 6, padding: "10px 14px",
            cursor: "pointer", fontSize: 13, fontWeight: 700, fontFamily: "inherit",
          }}>Reintentar</button>
          <button onClick={() => setReintento(null)} aria-label="Cerrar aviso de pago" style={{
            background: "transparent", color: "#1f2a37", border: "none", padding: "10px",
            cursor: "pointer", fontSize: 13, fontFamily: "inherit",
          }}>✕</button>
        </div>
      )}
      {open && (
        <Suspense fallback={null}>
          <PlanSelectionModal
            currentTier={currentTier}
            busy={busy}
            referralCode={referralCode}
            wompiOn={wompiOn}
            onSubscribe={(t) => { setOpen(false); subscribe(t); }}
            onClose={() => setOpen(false)}
          />
        </Suspense>
      )}
    </>
  );
}
