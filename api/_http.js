// ── _http.js ──────────────────────────────────────────────────────────────────
// CORS, respuestas JSON, fetch con timeout y handler de errores.
//
// DECISIONES DE DISEÑO:
//   - DEFAULT_APP_ORIGIN, splitOrigins y getAllowedOrigins son privados al módulo:
//     no forman parte de la API pública pero son necesarios para corsHeaders y
//     getAppBaseUrl, por eso viven aquí y no se exportan.
//   - fetchWithTimeout usa AbortSignal.timeout (disponible en Node 17+ y todos
//     los runtimes de Vercel actuales). Default 15s; para LLM streaming el caller
//     debe pasar un timeout mayor (~55s).
//   - handleApiError sigue la firma (err, res) compatible con Express/Connect para
//     los endpoints que usan el adaptador de Vercel.
//
// IMPORTADO POR: api/_auth.js (barrel) → todos los endpoints vía re-export.
// ─────────────────────────────────────────────────────────────────────────────

import { computeCostUsd } from "../src/aiModels.js";

// Origen de producción por defecto. Se usa como fallback cuando el caller no
// provee un origin reconocido, y como valor base de APP_BASE_URL.
const DEFAULT_APP_ORIGIN = "https://productivity-plus.vercel.app";

// Divide una variable de entorno tipo "url1,url2" en un array limpio.
const splitOrigins = (value = "") =>
  value
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

// Construye el Set de orígenes permitidos a partir de las variables de entorno.
// Se recalcula en cada llamada para reflejar cambios en env (relevante en tests).
const getAllowedOrigins = () => {
  const origins = new Set([
    DEFAULT_APP_ORIGIN,
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    ...splitOrigins(process.env.APP_BASE_URL),
    ...splitOrigins(process.env.ALLOWED_ORIGINS),
  ]);
  if (process.env.VERCEL_URL) origins.add(`https://${process.env.VERCEL_URL}`);
  return origins;
};

// Devuelve la URL base canónica de la app (para links en emails, redirects, etc.).
// Prioridad: APP_BASE_URL → VERCEL_URL → DEFAULT_APP_ORIGIN.
export const getAppBaseUrl = () => {
  const [configured] = splitOrigins(process.env.APP_BASE_URL);
  if (configured) return configured.replace(/\/$/, "");
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}`;
  return DEFAULT_APP_ORIGIN;
};

// Extrae el header "origin" de una Request (Fetch API) o de un IncomingMessage
// (Express). Abstrae la diferencia entre .get() y acceso directo a .headers.
export const getOrigin = (req) => {
  if (typeof req.headers?.get === "function") return req.headers.get("origin");
  return req.headers?.origin;
};

// Genera los headers CORS apropiados para el origin dado.
// Si el origin no está en la lista permitida, responde con DEFAULT_APP_ORIGIN
// (no bloquea, pero el browser rechazará la respuesta — comportamiento correcto).
export const corsHeaders = (origin) => {
  const allowed = getAllowedOrigins();
  const allowOrigin = origin && allowed.has(origin) ? origin : DEFAULT_APP_ORIGIN;
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Cron-Secret",
    "Vary": "Origin",
  };
};

// Aplica los headers CORS a una respuesta Express/Connect (res.setHeader).
// Devuelve el objeto de headers para que el caller pueda inspeccionarlos si lo necesita.
export const applyCors = (req, res) => {
  const headers = corsHeaders(getOrigin(req));
  Object.entries(headers).forEach(([key, value]) => res.setHeader(key, value));
  return headers;
};

// Construye una Response (Fetch API) con body JSON y Content-Type correcto.
// Acepta headers adicionales para que el caller pueda añadir CORS u otros.
export const jsonResponse = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, "Content-Type": "application/json" },
  });

// fetch con timeout duro (H-004). Evita que una API externa lenta cuelgue la
// función serverless hasta agotar su maxDuration. Si el caller ya pasa su
// propio AbortSignal, se respeta. Default 15s (suficiente para MP/Resend);
// para llamadas LLM en streaming usar un timeout mayor (~55s).
export const fetchWithTimeout = (url, options = {}, timeoutMs = 15000) =>
  fetch(url, {
    ...options,
    signal: options.signal || AbortSignal.timeout(timeoutMs),
  });

// Señal para una llamada al modelo: se corta por tiempo o si el navegador se va.
export const senalModelo = (req, timeoutMs) => {
  const porTiempo = AbortSignal.timeout(timeoutMs);
  return req.signal && AbortSignal.any ? AbortSignal.any([req.signal, porTiempo]) : porTiempo;
};

// Traduce el flujo SSE de Anthropic a texto plano para el navegador.
//   sinTexto    mensaje de error cuando el modelo termina sin escribir nada
//   aceptaRechazo  true: un rechazo del modelo va a alTerminar; si no, es un fallo
//   alTerminar  (r, enviar) => terminó con stop_reason; `enviar` añade texto al final
//   alFallar    (r, error)  => corte, evento error, sin texto, o navegador que se fue
// r: { texto, hayTexto, stopReason, cancelado, uso: { modelo, tokens_input,
// tokens_output, cost_usd } }. Se llama a uno de los dos, una sola vez, y siempre
// antes de cerrar la respuesta: después la función puede dejar de ejecutarse.
export const flujoIa = (respuesta, { modelo, senal, sinTexto, aceptaRechazo = false, alTerminar, alFallar }) => {
  const reader = respuesta.body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let texto = "";
  let pendiente = "";      // espacios iniciales, hasta que llegue texto de verdad
  let hayTexto = false;
  let stopReason = null;
  let errorProveedor = null;
  let cerrado = false;
  let inputTokens = null;
  let outputTokens = null; // solo llega en message_delta, casi al final
  let cacheWriteTokens = 0;
  let cacheReadTokens = 0;

  const resumen = (cancelado = false) => ({
    texto, hayTexto, stopReason, cancelado,
    uso: {
      modelo,
      tokens_input: inputTokens,
      tokens_output: outputTokens,
      // Si se corta antes de message_delta la salida no se conoce: cuenta lo que sí.
      cost_usd: computeCostUsd(modelo, { inputTokens, outputTokens: outputTokens ?? 0, cacheWriteTokens, cacheReadTokens }),
    },
  });

  return new ReadableStream({
    async start(controller) {
      const enviar = (t) => {
        try { controller.enqueue(encoder.encode(t)); } catch { /* el navegador ya no lee */ }
      };
      const procesarLinea = (linea) => {
        if (errorProveedor || cerrado || !linea.startsWith("data: ")) return;
        let evt;
        try { evt = JSON.parse(linea.slice(6)); } catch { return; } // keepalive o [DONE]
        if (evt.type === "content_block_delta" && evt.delta?.type === "text_delta") {
          const trozo = evt.delta.text;
          texto += trozo;
          if (hayTexto) return enviar(trozo);
          pendiente += trozo;
          if (!trozo.trim()) return;
          hayTexto = true;
          enviar(pendiente);
        } else if (evt.type === "message_start" && evt.message?.usage) {
          inputTokens = evt.message.usage.input_tokens;
          cacheWriteTokens = evt.message.usage.cache_creation_input_tokens || 0;
          cacheReadTokens = evt.message.usage.cache_read_input_tokens || 0;
        } else if (evt.type === "message_delta") {
          if (evt.delta?.stop_reason) stopReason = evt.delta.stop_reason;
          if (evt.usage?.output_tokens) outputTokens = evt.usage.output_tokens;
        } else if (evt.type === "error") {
          errorProveedor = new Error(evt.error?.message || "Error del flujo de IA");
        }
      };

      let error = null;
      let buffer = "";
      try {
        while (!errorProveedor) {
          const { done, value } = await reader.read();
          buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
          const lineas = buffer.split("\n");
          buffer = done ? "" : lineas.pop();
          lineas.forEach(procesarLinea);
          if (done) break;
        }
        error = errorProveedor;
      } catch (err) {
        error = err;
      }
      if (cerrado) return; // el navegador se fue: ya lo atendió cancel()
      cerrado = true;

      if (errorProveedor) await reader.cancel().catch(() => {});
      if (!error && !stopReason) error = new Error(hayTexto ? "La respuesta de la IA se cortó." : sinTexto);
      if (!error && (stopReason === "refusal" ? !aceptaRechazo : !hayTexto)) error = new Error(sinTexto);
      if (!error) {
        try { await alTerminar(resumen(), enviar); }
        catch (err) { console.error("[ia] no se pudo cerrar la generación:", err?.message); }
        try { controller.close(); } catch { /* el navegador se fue justo al final */ }
        return;
      }
      try {
        await alFallar(resumen(!!senal?.aborted && senal.reason?.name !== "TimeoutError"), error); // el tope de tiempo no es una cancelación
      } catch (err) {
        console.error("[ia] no se pudo cerrar la generación fallida:", err?.message);
      }
      controller.error(error);
    },
    async cancel() {
      if (cerrado) return;
      cerrado = true;
      await reader.cancel().catch(() => {}); // corta la llamada al modelo
      try {
        await alFallar(resumen(true), new Error("cancelado por el navegador"));
      } catch (err) {
        console.error("[ia] no se pudo cerrar la generación cancelada:", err?.message);
      }
    },
  });
};

// Anota una generación en uso_ia (20261222140000), a nombre del dueño del tablero.
// Es contabilidad: si falla se registra, pero no tumba la respuesta.
export const registrarUsoIa = async (admin, fila) => {
  if (!admin) return;
  try {
    const { data: proyecto } = await admin.from("projects")
      .select("owner_id").eq("id", fila.project_id).maybeSingle();
    const { error } = await admin.from("uso_ia").insert({ owner_id: proyecto?.owner_id ?? null, ...fila });
    if (error) console.error("[ia] no se pudo registrar el uso:", error.message);
  } catch (e) {
    console.error("[ia] no se pudo registrar el uso:", e?.message);
  }
};

// Lo que se puede contar de un error: el mensaje solo si lleva un status puesto a
// propósito. Un 500 es siempre genérico y su detalle queda en el registro.
export const errorPublico = (err) => {
  const status = err?.status || 500;
  if (status !== 500) return { status, error: err.message || "Error interno" };
  console.error("[api] error interno:", err);
  return { status, error: "Error interno" };
};

// Handler de error compatible con Express/Connect: traduce err.status al código
// HTTP y devuelve { error: mensaje } como JSON.
// Los endpoints que usan la Fetch API (jsonResponse) manejan errores inline;
// este handler es para los que usan res.json() de Express.
export const handleApiError = (err, res) => {
  const { status, error } = errorPublico(err);
  return res.status(status).json({ error });
};
