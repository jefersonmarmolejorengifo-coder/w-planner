import { supabase } from "../supabaseClient";
import { tomarSesion } from "./sesion";

// Cabeceras JSON + Bearer del usuario autenticado para llamar a las funciones
// /api/*. Extraído del monolito (H-002) para compartirlo con los paneles que se
// separaron a src/features/. Si la cuenta cambia mientras se lee la sesión, falla: lo
// que pidió una persona no sale con el token de otra.
export const getAuthJsonHeaders = async () => {
  const sigue = tomarSesion();
  const { data: { session } } = await supabase.auth.getSession();
  if (!session?.access_token || !sigue()) throw new Error("Debes iniciar sesión nuevamente.");
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${session.access_token}`,
  };
};
