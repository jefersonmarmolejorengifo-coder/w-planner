import { useEffect, useRef, useState } from "react";

// Aviso previo del cambio de textos legales. No bloquea; se recuerda al cerrarlo.
const CLAVE = "pp_aviso_legal_2027_01b";
const RIGEN = Date.parse("2027-01-10T00:00:00-05:00"); // desde ese día el aviso ya no aplica
const enlace = { color: "#4dd8e8", textDecoration: "underline" };

export default function AvisoLegal() {
  const [visible, setVisible] = useState(() => {
    if (Date.now() >= RIGEN) return false;
    try { return !localStorage.getItem(CLAVE); } catch { return true; }
  });
  const ref = useRef(null);
  // Reserva el alto del aviso al final de la página para que no tape el último control.
  useEffect(() => {
    if (!visible) return;
    const antes = document.body.style.paddingBottom;
    document.body.style.paddingBottom = `${ref.current.offsetHeight + 24}px`;
    return () => { document.body.style.paddingBottom = antes; };
  }, [visible]);
  if (!visible) return null;
  const cerrar = () => {
    try { localStorage.setItem(CLAVE, "1"); } catch { /* sin almacenamiento: se cierra solo por esta visita */ }
    setVisible(false);
  };
  return (
    <aside ref={ref} className="pp-aviso-legal" aria-label="Cambios en los textos legales"
      style={{ position: "fixed", left: 12, right: 12, bottom: 12, maxWidth: 420, zIndex: 900, boxSizing: "border-box", background: "#1a1a2e", color: "#fff", border: "1px solid rgba(255,255,255,0.25)", borderRadius: 12, padding: "12px 14px", fontSize: 13, lineHeight: 1.5, boxShadow: "0 8px 32px rgba(0,0,0,0.4)" }}>
      <style>{"@media print { .pp-aviso-legal { display: none; } }"}</style>
      <div>
        Nuestros textos legales cambian el 10 de enero de 2027:{" "}
        <a href="/terminos" target="_blank" rel="noopener" style={enlace}>Términos</a>,{" "}
        <a href="/privacidad" target="_blank" rel="noopener" style={enlace}>Privacidad</a> y{" "}
        <a href="/tratamiento-datos" target="_blank" rel="noopener" style={enlace}>Tratamiento de datos</a>.{" "}
        Ahora nombran a todos los servicios que reciben tus datos, algunos desde antes, y dicen que
        usamos algunos para vigilar el servicio con inteligencia artificial y calcular la comisión de
        quien te recomendó.
      </div>
      <button type="button" onClick={cerrar}
        style={{ marginTop: 8, minHeight: 36, padding: "6px 14px", background: "transparent", color: "#fff", border: "1px solid rgba(255,255,255,0.4)", borderRadius: 8, cursor: "pointer", fontSize: 13, fontFamily: "inherit" }}>
        Cerrar aviso
      </button>
    </aside>
  );
}
