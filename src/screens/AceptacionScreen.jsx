import { lazy, Suspense, useState } from "react";
import { supabase } from '../supabaseClient';
import { aceptarTextos } from '../lib/aceptacion';
import { useDialog } from '../useDialog';

const PremiumPanel = lazy(() => import('../features/config/PremiumPanel'));

const CORREO_DERECHOS = 'info@softatumedida.com'; // el de los textos legales
const enlace = { color: "#4dd8e8", textDecoration: "underline" };
const secundario = { background: "transparent", color: "rgba(255,255,255,0.8)", border: "none", padding: "10px 6px", minHeight: 44, cursor: "pointer", fontSize: 13, fontWeight: 600, fontFamily: "inherit", textDecoration: "underline" };
const casilla = { display: "flex", alignItems: "flex-start", gap: 10, padding: "10px 0", fontSize: 14, lineHeight: 1.5, color: "rgba(255,255,255,0.9)", cursor: "pointer" };
const check = { width: 22, height: 22, margin: 0, flexShrink: 0, accentColor: "#149cac" };

// ─── AceptacionScreen ─────────────────────────────────────
// Se muestra con la sesión iniciada mientras falte aceptar los textos vigentes.
//   textos    { version, ruta }, o null si no se pudo consultar: se ofrece reintentar, sin
//             enlaces, porque no se sabe qué versión rige
//   onSeguir  vuelve a consultar y, si ya está aceptado, entra a la app
// Sin aceptar siempre se puede ver y cancelar el plan, pedir el borrado y cerrar sesión.
export default function AceptacionScreen({ textos, onSeguir }) {
  const dialogRef = useDialog();
  const [marcas, setMarcas] = useState({ terminos: false, datos: false });
  const [ocupado, setOcupado] = useState(false);
  const [error, setError] = useState('');
  const [verPlan, setVerPlan] = useState(false);

  const texto = (pagina, nombre) => (
    <a href={`${textos.ruta}/${pagina}`} target="_blank" rel="noopener" style={enlace}>{nombre}</a>
  );
  const marcar = (campo) => (e) => {
    const { checked } = e.target;
    setMarcas((m) => ({ ...m, [campo]: checked }));
  };

  const enviar = async (e) => {
    e.preventDefault();
    if (ocupado) return;
    setOcupado(true); setError('');
    try {
      if (textos) {
        const r = await aceptarTextos(textos.version);
        if (!r) { setError('No pudimos guardar tu aceptación. Intenta de nuevo.'); return; }
        if (!r.aceptada) {
          setMarcas({ terminos: false, datos: false });
          setError('Los textos cambiaron mientras los leías. Revísalos y vuelve a aceptar.');
        }
      }
      await onSeguir();
    } finally {
      setOcupado(false);
    }
  };

  const salir = async () => {
    const { error: err } = await supabase.auth.signOut();
    if (err) setError('No pudimos cerrar tu sesión. Revisa tu conexión e intenta de nuevo.');
  };

  return (
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="aceptacion-titulo" tabIndex={-1}
      style={{ position: "fixed", inset: 0, background: "linear-gradient(160deg,#0d0d1a 0%,#1a1a2e 50%,#2d1b4e 100%)", colorScheme: "dark", display: "flex", alignItems: "flex-start", justifyContent: "center", zIndex: 9998, padding: 20, overflowY: "auto" }}>
      <div style={{ width: "100%", maxWidth: 460, margin: "auto" }}>
        <form onSubmit={enviar} style={{ background: "rgba(255,255,255,0.05)", border: "1px solid rgba(255,255,255,0.1)", borderRadius: 20, padding: "28px 24px", boxShadow: "0 20px 60px rgba(0,0,0,0.5)" }}>
          <h1 id="aceptacion-titulo" style={{ fontSize: 20, fontWeight: 800, color: "#fff", margin: "0 0 8px" }}>Antes de seguir</h1>
          {textos ? (
            <>
              <p style={{ fontSize: 14, color: "rgba(255,255,255,0.75)", lineHeight: 1.6, margin: "0 0 10px" }}>
                Para usar Productivity-Plus necesitamos tu aceptación. Te la pedimos una sola vez por cada versión de los textos.
              </p>
              <label style={casilla}>
                <input type="checkbox" required checked={marcas.terminos} onChange={marcar('terminos')} style={check} />
                <span>Acepto los {texto('terminos', 'Términos y condiciones')}.</span>
              </label>
              <label style={casilla}>
                <input type="checkbox" required checked={marcas.datos} onChange={marcar('datos')} style={check} />
                <span>Autorizo el tratamiento de mis datos según la {texto('tratamiento-datos', 'Política de tratamiento de datos')} y la {texto('privacidad', 'Política de privacidad')}.</span>
              </label>
            </>
          ) : (
            <p role="alert" style={{ fontSize: 14, color: "rgba(255,255,255,0.75)", lineHeight: 1.6, margin: "0 0 10px" }}>
              No pudimos comprobar si ya aceptaste los Términos y el Tratamiento de datos. Revisa tu conexión e intenta de nuevo.
            </p>
          )}
          {error && <div role="alert" style={{ fontSize: 13, color: "#f87171", fontWeight: 500, marginTop: 6 }}>{error}</div>}
          <button type="submit" className="pp-auth-primary" disabled={ocupado}
            style={{ background: ocupado ? "#555" : "linear-gradient(135deg,#bf5803,#a94d02)", color: "#fff", border: "none", borderRadius: 10, padding: 13, minHeight: 44, cursor: ocupado ? "default" : "pointer", fontWeight: 700, fontSize: 14, width: "100%", marginTop: 14, fontFamily: "inherit" }}>
            {ocupado ? "Un momento…" : textos ? "Aceptar y entrar" : "Reintentar"}
          </button>
        </form>

        <div style={{ marginTop: 14, fontSize: 13, lineHeight: 1.6, color: "rgba(255,255,255,0.75)", textAlign: "center" }}>
          <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "center", gap: "0 16px" }}>
            <button type="button" aria-expanded={verPlan} onClick={() => setVerPlan((v) => !v)} style={secundario}>Ver o cancelar mi plan</button>
            <button type="button" onClick={salir} style={secundario}>Cerrar sesión</button>
          </div>
          {verPlan && (
            <div style={{ textAlign: "left", colorScheme: "light", margin: "8px 0" }}>
              <Suspense fallback={<div style={{ textAlign: "center" }}>Cargando…</div>}><PremiumPanel /></Suspense>
            </div>
          )}
          <p style={{ margin: "6px 0 0" }}>
            Si no aceptas, puedes pedir que cancelemos tu plan o borremos tu cuenta y tus datos: escríbenos desde tu correo registrado a{" "}
            <a href={`mailto:${CORREO_DERECHOS}?subject=${encodeURIComponent('Borrar mi cuenta de Productivity-Plus')}`} style={enlace}>{CORREO_DERECHOS}</a>.
          </p>
        </div>
      </div>
    </div>
  );
}
