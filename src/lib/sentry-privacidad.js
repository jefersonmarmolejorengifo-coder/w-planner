const CONTEXTOS_PERMITIDOS = ['trace', 'runtime', 'os', 'browser']
const CATEGORIAS_DESCARTADAS = new Set(['console', 'ui.input'])
const CATEGORIAS_CON_URL = new Set(['navigation', 'fetch', 'xhr', 'http'])
const CAMPOS_URL = ['url', 'from', 'to']

export function redactarTexto(texto) {
  if (typeof texto !== 'string') return texto

  return texto
    .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, '[correo]')
    .replace(/(?:\+57[ .-]?)?3\d{2}(?:[ .-]?\d{3})(?:[ .-]?\d{4})/g, '[numero]')
    .replace(/\d{1,3}(?:\.\d{3}){2,3}/g, '[numero]')
    .replace(/\d{6,}/g, '[numero]')
    .replace(/[A-Za-z0-9_-]{24,}/g, '[token]')
}

function sanearUrl(valor) {
  if (typeof valor !== 'string') return valor

  try {
    const esAbsoluta = /^[A-Za-z][A-Za-z\d+.-]*:\/\//.test(valor) || valor.startsWith('//')
    const url = new URL(valor, 'https://sentry.invalid')
    return `${esAbsoluta ? url.origin : ''}${url.pathname}`
  } catch {
    return valor.split(/[?#]/, 1)[0]
  }
}

export function sanearMigaSentry(miga) {
  if (!miga || CATEGORIAS_DESCARTADAS.has(miga.category)) return null

  const migaSaneada = {
    ...miga,
    ...(typeof miga.message === 'string'
      ? { message: redactarTexto(miga.message) }
      : {}),
  }

  if (CATEGORIAS_CON_URL.has(miga.category) && miga.data) {
    const dataSaneada = {}

    for (const campo of CAMPOS_URL) {
      if (campo in miga.data) dataSaneada[campo] = sanearUrl(miga.data[campo])
    }

    if ('method' in miga.data) dataSaneada.method = miga.data.method
    if ('status_code' in miga.data) dataSaneada.status_code = miga.data.status_code
    migaSaneada.data = dataSaneada
  }

  return migaSaneada
}

export function sanearEventoSentry(event) {
  const eventoSaneado = {
    ...event,
    ...(typeof event.message === 'string'
      ? { message: redactarTexto(event.message) }
      : {}),
  }

  delete eventoSaneado.user
  delete eventoSaneado.extra

  if (event.logentry) {
    eventoSaneado.logentry = {
      ...event.logentry,
      ...(typeof event.logentry.message === 'string'
        ? { message: redactarTexto(event.logentry.message) }
        : {}),
    }
  }

  if (event.request) {
    eventoSaneado.request = { method: event.request.method }
  }

  if (event.contexts) {
    eventoSaneado.contexts = Object.fromEntries(
      CONTEXTOS_PERMITIDOS.filter((contexto) => contexto in event.contexts).map(
        (contexto) => [contexto, event.contexts[contexto]],
      ),
    )
  }

  if (event.exception?.values) {
    eventoSaneado.exception = {
      ...event.exception,
      values: event.exception.values.map((excepcion) => ({
        ...excepcion,
        ...(typeof excepcion.value === 'string'
          ? { value: redactarTexto(excepcion.value) }
          : {}),
      })),
    }
  }

  if (event.breadcrumbs) {
    eventoSaneado.breadcrumbs = event.breadcrumbs
      .map(sanearMigaSentry)
      .filter((miga) => miga !== null)
  }

  return eventoSaneado
}
