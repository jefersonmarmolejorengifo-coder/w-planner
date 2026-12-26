import * as Sentry from '@sentry/react';
import { supabase } from '../supabaseClient';

// Aceptación de los textos legales vigentes. La versión, la ruta de los textos y la
// fecha las pone la base (migración 20261226120000).

// Devuelve { aceptada, version, ruta }, o null si no se pudo consultar.
const llamar = async (rpc, args) => {
  try {
    const { data, error } = await supabase.rpc(rpc, args).abortSignal(AbortSignal.timeout(10000));
    if (!error && data) return data;
    // Código nuevo sin la migración: no se bloquea a nadie, pero queda dicho. Solo
    // PGRST202 (la API no conoce la función); 42883 es que falta algo por dentro.
    if (error?.code === 'PGRST202') {
      console.error('[aceptacion] falta la migración 20261226120000: no se pide la aceptación.');
      Sentry.captureMessage('Falta la migración de aceptación legal: no se está pidiendo', 'error');
      return { aceptada: true };
    }
    console.error('[aceptacion]', rpc, error?.code, error?.message);
  } catch (e) {
    console.error('[aceptacion]', rpc, e?.message);
  }
  return null;
};

export const leerAceptacion = () => llamar('mi_aceptacion_legal');
// versionVista: la que se mostró. Si ya no es la vigente no se guarda y vuelve aceptada: false.
export const aceptarTextos = (versionVista) => llamar('aceptar_textos_legales', { p_version_vista: versionVista });
