import * as Sentry from '@sentry/react';
import { supabase } from '../supabaseClient';
import { getAuthJsonHeaders } from './authHeaders';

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

// Lo pagado, según el servidor: { hasta, renueva, cancelable }, o null si no se pudo leer.
export const leerPlanPagado = async () => {
  try {
    const res = await fetch('/api/subscription-portal?plan=1', { headers: await getAuthJsonHeaders(), signal: AbortSignal.timeout(8000) });
    const plan = res.ok ? await res.json() : null;
    return typeof plan?.cancelable === 'boolean' ? plan : null;
  } catch (e) {
    console.error('[aceptacion] no se pudo leer el plan:', e?.message);
    return null;
  }
};
// Quien no aceptó y ya no renueva usa la app hasta el final de lo que pagó.
export const conservaLoPagado = (plan) => !!plan?.hasta && !plan.renueva && Date.parse(plan.hasta) > Date.now();

// «No acepto»: cancela la renovación. Devuelve { error } o {}.
export const noAceptarTextos = async () => {
  try {
    const res = await fetch('/api/subscription-portal', { method: 'POST', headers: await getAuthJsonHeaders(), body: JSON.stringify({ no_acepto: true }) });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.cancelado === true) return {};
    // Sin datos personales. 409: ya había aceptado; 429: demasiados intentos.
    if (![409, 429].includes(res.status)) Sentry.captureMessage(`No acepta: cancelación sin confirmar (${res.status})`, 'error');
    if (data.error) return { error: data.error };
  } catch (e) {
    console.error('[aceptacion] no se pudo cancelar:', e?.message);
  }
  return { error: 'No sabemos si tu plan quedó cancelado: cuenta con que NO lo está y se puede volver a cobrar. Revisa tu conexión e intenta de nuevo.' };
};

export const fechaPagada = (hasta) => new Date(hasta).toLocaleDateString('es-CO', {
  day: 'numeric', month: 'long', year: 'numeric', timeZone: 'America/Bogota',
});
