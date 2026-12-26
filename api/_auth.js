// ── _auth.js ──────────────────────────────────────────────────────────────────
// Autenticación JWT, control de acceso a proyectos, rate limiting y billing.
//
// RESPONSABILIDAD: todo lo que requiere verificar identidad o permisos antes de
// ejecutar lógica de negocio. No gestiona HTTP ni validación de inputs; esas
// responsabilidades viven en _http.js y _validation.js respectivamente.
//
// BARREL AL FINAL: re-exporta _validation.js, _http.js y _supabase.js para que
// los ~15 endpoints que hacen `import { x } from "./_auth.js"` no necesiten
// cambiar sus imports. Cualquier símbolo que antes vivía en este archivo sigue
// disponible desde aquí.
//
// VERIFICACIÓN DE COLISIONES: los nombres exportados por cada módulo son disjuntos.
//   _validation.js → MAX_USER_MESSAGE_CHARS, BadRequestError, requireString,
//                    requirePositiveInt, requireEnum, isDateOnly, requireDateRange
//   _http.js       → getAppBaseUrl, getOrigin, corsHeaders, applyCors,
//                    jsonResponse, fetchWithTimeout, handleApiError
//   _supabase.js   → getSupabaseUrl, getSupabaseAnonKey, getSupabaseServiceKey,
//                    createSupabase, createAdminClient
//   _auth.js       → getBearerToken, getAuthenticatedUser, assertProjectAccess,
//                    enforceRateLimit, assertProjectCanUseIa, secretoValido,
//                    finDiaColombia, finPeriodoPagado, finPagado,
//                    planVivo, hubSigueVivo, intentosDe, mpSigueVivo, periodoPagado
// ─────────────────────────────────────────────────────────────────────────────

import { jwtVerify, createRemoteJWKSet } from "jose";
import { createAdminClient, createSupabase, getSupabaseUrl } from "./_supabase.js";

// ── JWKS (privado al módulo) ──────────────────────────────────────────────────
// Cachea el RemoteJWKSet para no reconstruir la URL en cada verificación.
// Se invalida si cambia SUPABASE_URL (útil en tests que alteran process.env).
let _jwksCache;
const getJwks = () => {
  const url = getSupabaseUrl();
  if (!url) throw new Error("Supabase URL is not configured");
  if (!_jwksCache || _jwksCache.url !== url) {
    _jwksCache = {
      url,
      jwks: createRemoteJWKSet(new URL(`${url}/auth/v1/.well-known/jwks.json`), {
        cacheMaxAge: 10 * 60 * 1000,
        cooldownDuration: 30 * 1000,
      }),
    };
  }
  return _jwksCache.jwks;
};

// ── Autenticación ─────────────────────────────────────────────────────────────

// Extrae el Bearer token del header Authorization. Devuelve null si no existe
// o si el header no sigue el formato "Bearer <token>".
export const getBearerToken = (req) => {
  const auth =
    typeof req.headers?.get === "function"
      ? req.headers.get("authorization")
      : req.headers?.authorization;
  if (!auth?.startsWith("Bearer ")) return null;
  return auth.slice("Bearer ".length).trim();
};

// Verifica el JWT contra la JWKS pública de Supabase (firma criptográfica).
// No depende de auth.sessions; sobrevive logins múltiples y rotaciones de la
// tabla de sesiones que rompen `auth.getUser(token)` server-side.
// Lanza con .status 401 si el token es inválido o está expirado, y 403 si falta
// aceptar los textos legales vigentes. sinAceptacion: true solo para lo que debe
// poder hacer quien no acepta (ver y cancelar su plan). paraComprar: true exige la
// aceptación siempre; sin él, quien no aceptó y ya no renueva usa lo que pagó hasta
// su último día.
export const getAuthenticatedUser = async (token, { sinAceptacion = false, paraComprar = false } = {}) => {
  const user = await verificarToken(token);
  if (!sinAceptacion) await exigirAceptacion(token, paraComprar ? null : user.id);
  return user;
};

// La versión vigente y quién aceptó los decide la base (migración 20261226120000).
const exigirAceptacion = async (token, usuarioConPlan) => {
  const { data, error } = await createSupabase(token).rpc("mi_aceptacion_legal");
  if (data?.aceptada === true) return;
  // Código nuevo sin la migración: no se bloquea a nadie, pero queda dicho. Solo
  // PGRST202 (la API no conoce la función); 42883 es que falta algo por dentro.
  if (error?.code === "PGRST202") {
    console.error("[aceptacion] falta la migración 20261226120000: no se exige la aceptación.");
    return;
  }
  if (error || !data) console.error("[aceptacion] no se pudo consultar:", error?.message);
  else if (usuarioConPlan && await conservaLoPagado(usuarioConPlan)) return;
  const err = error || !data
    ? new Error("No pudimos comprobar tu aceptación de los términos. Intenta de nuevo en unos minutos.")
    : new Error("Para seguir, recarga la página y acepta los términos y el tratamiento de datos vigentes.");
  err.status = error || !data ? 503 : 403;
  throw err;
};

const conservaLoPagado = async (userId) => {
  try {
    const { hasta, renueva } = await periodoPagado(createAdminClient(), userId);
    return !!hasta && !renueva;
  } catch (e) {
    console.error("[aceptacion] no se pudo consultar el plan:", e?.message);
    throw Object.assign(new Error("No pudimos comprobar tu plan. Intenta de nuevo en unos minutos."), { status: 503 });
  }
};

const verificarToken = async (token) => {
  if (!token) {
    const err = new Error("Authorization bearer token is required");
    err.status = 401;
    throw err;
  }

  const supabaseUrl = getSupabaseUrl();
  if (!supabaseUrl) {
    const err = new Error("Supabase URL is not configured");
    err.status = 500;
    throw err;
  }

  try {
    const { payload } = await jwtVerify(token, getJwks(), {
      issuer: `${supabaseUrl}/auth/v1`,
      audience: "authenticated",
      clockTolerance: 30,
    });
    if (!payload.sub) {
      const err = new Error("Token sin claim 'sub'");
      err.status = 401;
      throw err;
    }
    return {
      id: payload.sub,
      email: payload.email || null,
      role: payload.role || "authenticated",
      aud: payload.aud,
      app_metadata: payload.app_metadata || {},
      user_metadata: payload.user_metadata || {},
    };
  } catch (cause) {
    const err = new Error(cause?.message || "Sesión inválida o expirada");
    err.status = 401;
    throw err;
  }
};

// ── Control de acceso ─────────────────────────────────────────────────────────

// Verifica que el usuario tenga acceso al proyecto (owner o miembro).
// ownerOnly=true rechaza miembros con 403.
// Busca membresía por user_id y, si no encuentra, por email (invitados pendientes).
export const assertProjectAccess = async (supabase, user, projectId, { ownerOnly = false } = {}) => {
  const id = Number(projectId);
  if (!Number.isInteger(id) || id <= 0) {
    const err = new Error("projectId inválido");
    err.status = 400;
    throw err;
  }

  const { data: project, error: projectError } = await supabase
    .from("projects")
    .select("id, name, invite_code, owner_id, config")
    .eq("id", id)
    .single();

  if (projectError || !project) {
    const err = new Error("Proyecto no encontrado");
    err.status = 404;
    throw err;
  }

  const isOwner = project.owner_id === user.id;
  if (isOwner) return { project, role: "owner" };

  if (ownerOnly) {
    const err = new Error("Solo el dueño del proyecto puede realizar esta acción");
    err.status = 403;
    throw err;
  }

  const { data: memberById } = await supabase
    .from("project_members")
    .select("id")
    .eq("project_id", id)
    .eq("user_id", user.id)
    .maybeSingle();

  let member = memberById;
  if (!member && user.email) {
    const { data: memberByEmail } = await supabase
      .from("project_members")
      .select("id")
      .eq("project_id", id)
      .eq("email", user.email)
      .maybeSingle();
    member = memberByEmail;
  }

  if (!member) {
    const err = new Error("No tienes acceso a este proyecto");
    err.status = 403;
    throw err;
  }

  return { project, role: "member" };
};

// ── Rate limiting (H-010) ─────────────────────────────────────────────────────
// Llama a la RPC check_rate_limit (migración 033) que incrementa un contador de
// ventana fija y devuelve si sigue dentro del límite. Lanza 429 si se excede.
// Fail-open ante errores de infraestructura (incluida la RPC ausente, 42883)
// para no romper la feature si la migración no está aplicada. Con estricto=true
// (IA y correo, que cuestan dinero) no poder consultar el límite es un 503.
// `supabase` debe ser el cliente service_role: con el token del usuario, él mismo
// podría gastar el contador de otro llamando a la RPC.
//   key            identificador del bucket, p.ej. `invite:<userId>`
//   max            máximo de solicitudes por ventana
//   windowSeconds  tamaño de la ventana en segundos
export const enforceRateLimit = async (supabase, { key, max, windowSeconds, estricto = false }) => {
  const sinLimite = (detalle) => {
    console.warn("[rateLimit] no se pudo consultar:", detalle);
    if (!estricto) return;
    const err = new Error("No pudimos procesar tu solicitud ahora. Intenta de nuevo en unos minutos.");
    err.status = 503;
    throw err;
  };
  if (!supabase) return sinLimite("falta la clave service_role");
  try {
    const { data: allowed, error } = await supabase.rpc("check_rate_limit", {
      p_key: key,
      p_max: max,
      p_window_seconds: windowSeconds,
    });
    if (error) return sinLimite(error.message);
    if (allowed === false) {
      const err = new Error("Demasiadas solicitudes. Espera un momento e intenta de nuevo.");
      err.status = 429;
      throw err;
    }
  } catch (e) {
    if (e?.status) throw e;
    return sinLimite(e?.message);
  }
};

// Compara un secreto recibido en tiempo constante. Vale en edge y en Node.
export const secretoValido = (recibido, esperado) => {
  if (!recibido || !esperado) return false;
  const a = new TextEncoder().encode(String(recibido));
  const b = new TextEncoder().encode(String(esperado));
  let dif = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) dif |= (a[i] ?? 0) ^ b[i];
  return dif === 0;
};

// ── Vigencia del plan ─────────────────────────────────────────────────────────
// Espejo en JS de fin_dia_colombia y plan_vigente (20261222140000) para los
// manejadores de pagos. El acceso lo decide siempre la base.

const COLOMBIA_MS = 5 * 3600_000; // UTC-5 fijo, sin horario de verano

// Medianoche de Colombia que cierra el día de `fecha`. Las 00:00 UTC exactas son
// una fecha sin hora, y se leen por su día UTC.
export const finDiaColombia = (fecha) => {
  const ms = new Date(fecha).getTime();
  const dia = new Date(ms % 86_400_000 === 0 ? ms : ms - COLOMBIA_MS);
  return new Date(Date.UTC(dia.getUTCFullYear(), dia.getUTCMonth(), dia.getUTCDate() + 1) + COLOMBIA_MS);
};

// Fin del mes que paga un cobro: último segundo del día en Colombia (04:59:59 UTC).
export const finPeriodoPagado = (fechaCobro) => {
  const d = new Date(new Date(fechaCobro).getTime() - COLOMBIA_MS);
  const diasDelMes = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 2, 0)).getUTCDate();
  const dia = Math.min(d.getUTCDate(), diasDelMes);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, dia + 1) + COLOMBIA_MS - 1000);
};

// Hasta cuándo está pagado, o null si no hay fecha. `fila`: users_premium.
export const finPagado = (fila) => {
  const porFecha = fila?.current_period_end ? finDiaColombia(fila.current_period_end) : null;
  const porPago = fila?.last_payment_at ? finDiaColombia(finPeriodoPagado(fila.last_payment_at)) : null;
  if (fila?.metadata?.provider === "wompi-hub" || !porFecha || !porPago) return porFecha || porPago;
  return porFecha > porPago ? porFecha : porPago;
};

// ¿Tiene acceso ahora? 'active' (con su gracia de 7 días) o de baja/en pausa con
// el periodo pagado sin vencer.
export const planVivo = (fila, ahora = Date.now()) => {
  if (!fila?.tier || fila.tier === "free") return false;
  const fin = finPagado(fila);
  if (fila.status === "cancelled") return !!fin && fin.getTime() > ahora;
  if (fila.status !== "active") return false;
  return fila.metadata?.grant === "comp" || !fila.current_period_end || fin.getTime() + 7 * 86_400_000 > ahora;
};

// ── ¿Qué puede volver a cobrar? ───────────────────────────────────────────────

/**
 * ¿Hay una suscripción del Hub que pueda volver a cobrar? Desde aquí no se cancela.
 * Con `enPausa` cuenta también la pausada con días pagados: no está cancelada.
 */
export async function hubSigueVivo(admin, userId, fila, { enPausa = false } = {}) {
  if (fila?.metadata?.provider === "wompi-hub" && fila.status === "active" && planVivo(fila)
      && fila.metadata.grant !== "comp") return true;
  // Vencida, devuelta, debajo de un plan de Mercado Pago o junto a otra cancelada: lo
  // dicen los avisos guardados. Sin constancia de la baja, sigue viva.
  const { data, error } = await admin.rpc("hub_sigue_vivo", { p_user_id: userId, p_en_pausa: enPausa });
  if (error) throw new Error(`leer la suscripción del Hub: ${error.message}`);
  return data === true;
}

export const intentosDe = (m) => {
  const lista = m?.mp_intentos || [];
  const p = m?.mp_pendiente;
  return p?.id && !lista.some((i) => i.id === p.id) ? [...lista, p] : lista;
};

/**
 * ¿Hay una suscripción de MP que pueda volver a cobrar? Según la fila, sin preguntar a
 * MP: ante la duda, sí. Un pago abierto que nunca se autorizó no cuenta.
 */
export function mpSigueVivo(fila) {
  const m = fila?.metadata || {};
  const actual = fila?.mp_preapproval_id;
  if (Object.values(m.mp_retiradas || {}).some((estado) => estado !== "cancelada")) return true;
  const intentos = intentosDe(m);
  if (intentos.some((i) => !i.cancelado && (i.autorizado_en || i.rechazado_en))) return true;
  if (!actual || m.mp_retiradas?.[actual] || intentos.some((i) => i.id === actual)) return false;
  const plan = m.provider !== "wompi-hub" ? fila
    : m.mp_debajo?.mp_preapproval_id === actual ? m.mp_debajo : null;
  if (!plan) return true;
  // Sin `baja` anotada, 'cancelled' es una baja de la versión anterior.
  return plan.status !== "pending" && plan.metadata?.baja !== "cancelacion"
    && !(plan.status === "cancelled" && !plan.metadata?.baja);
}

/**
 * Lo que `userId` tiene pagado. Lanza si no se pudo leer: nadie debe suponerlo.
 *   hasta       último instante pagado (ISO), o null si no queda un periodo vigente. Una
 *               cortesía, la mora y un periodo devuelto no cuentan
 *   renueva     algo puede volver a cobrarse solo. En pausa, no
 *   cancelable  queda algo que cancelar, también si está en pausa
 */
export async function periodoPagado(admin, userId) {
  if (!admin) throw new Error("falta la clave service_role");
  const { data: fila, error } = await admin.from("users_premium")
    .select("tier, status, current_period_end, last_payment_at, mp_preapproval_id, metadata")
    .eq("user_id", userId).maybeSingle();
  if (error) throw new Error(`leer users_premium: ${error.message}`);
  if (!fila) return { hasta: null, renueva: false, cancelable: false };

  const m = fila.metadata || {};
  const planes = [fila];
  if (m.hub_debajo) planes.push({ ...m.hub_debajo, metadata: { provider: "wompi-hub" } });
  for (let d = m.mp_debajo; d; d = d.metadata?.mp_debajo) planes.push(d);
  const fines = planes
    .filter((p) => p.tier && p.tier !== "free" && ["active", "cancelled"].includes(p.status) && p.metadata?.grant !== "comp")
    .map((p) => finPagado(p)?.getTime()).filter((fin) => fin > Date.now());

  // Una pausa en Mercado Pago no cobra hasta que la persona la reactive.
  const sinPausa = (p) => (p?.metadata?.baja === "pausa" ? { ...p, metadata: { ...p.metadata, baja: "cancelacion" } } : p);
  const enPausa = sinPausa(fila);
  const cobraMp = mpSigueVivo({ ...enPausa, metadata: { ...enPausa.metadata, mp_debajo: sinPausa(m.mp_debajo) } });
  const cobraHub = await hubSigueVivo(admin, userId, fila);
  return {
    hasta: fines.length ? new Date(Math.max(...fines) - 1000).toISOString() : null,
    renueva: cobraMp || cobraHub,
    cancelable: cobraHub || mpSigueVivo(fila) || await hubSigueVivo(admin, userId, fila, { enPausa: true }),
  };
}

// ── Billing / IA (H-006) ──────────────────────────────────────────────────────
// Verifica si el proyecto tiene IA habilitada Y su owner tiene premium activo.
// Lanza si no — los endpoints IA llaman esto antes de gastar tokens del LLM.
// Usa la RPC user_can_use_ia_on_project (migración 016).
//
// Fail-CLOSED si la RPC no existe (42883): bloqueamos para no regalar IA de
// pago ante un deploy con migraciones incompletas. Solo se tolera la ausencia
// si ALLOW_IA_WITHOUT_RPC="true" (uso en desarrollo local).
export const assertProjectCanUseIa = async (supabase, projectId) => {
  const { data, error } = await supabase.rpc("user_can_use_ia_on_project", {
    p_project_id: Number(projectId),
  });
  if (error) {
    if (error.code === "42883") {
      // función no existe (migración 016 no aplicada).
      if (process.env.ALLOW_IA_WITHOUT_RPC === "true") {
        console.warn("[assertProjectCanUseIa] RPC ausente y ALLOW_IA_WITHOUT_RPC=true → se permite IA (modo dev).");
        return;
      }
      console.error("[assertProjectCanUseIa] RPC user_can_use_ia_on_project ausente; bloqueando IA (fail-closed). Aplica la migración 016.");
      const err = new Error("La verificación de plan no está disponible (migración pendiente). Contacta al administrador.");
      err.status = 503;
      throw err;
    }
    console.error("[assertProjectCanUseIa] no se pudo verificar el plan:", error.message);
    const err = new Error("Error interno");
    err.status = 500;
    throw err;
  }
  if (data !== true) {
    const err = new Error("Este proyecto no tiene IA habilitada o la suscripción del owner no está activa. Activa el plan Pro o habilita IA en Configuración.");
    err.status = 402; // Payment Required
    throw err;
  }
};

// ── Barrel ────────────────────────────────────────────────────────────────────
// Re-exporta los módulos descompuestos para que todos los endpoints que hacen
// `import { x } from "./_auth.js"` sigan funcionando sin cambios.
// Los nombres son disjuntos entre los tres módulos y los de este archivo
// (verificado en el encabezado); no hay colisiones.
export * from "./_validation.js";
export * from "./_http.js";
export * from "./_supabase.js";
