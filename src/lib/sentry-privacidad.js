const CONTEXTOS_PERMITIDOS = ['trace', 'runtime', 'os', 'browser']
const CATEGORIAS_DESCARTADAS = new Set(['console', 'ui.input'])
const CATEGORIAS_CON_URL = new Set(['navigation', 'fetch', 'xhr', 'http'])
const CAMPOS_URL = ['url', 'from', 'to']
const CAMPOS_DATA_PERMITIDOS = [...CAMPOS_URL, 'method', 'status_code']

export function redactarTexto(texto) {
  if (typeof texto !== 'string') return texto

  return texto
    .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, '[correo]')
    .replace(/(?:\+57[ .-]?)?3\d{2}(?:[ .-]?\d{3})(?:[ .-]?\d{4})/g, '[numero]')
    .replace(/\d{1,3}(?:\.\d{3}){2,3}/g, '[numero]')
    .replace(/\d{6,}/g, '[numero]')
    .replace(/[A-Za-z0-9_-]{24,}/g, '[token]')
}

function sanearUrl(valor, quitarQueryYFragmento) {
  if (typeof valor !== 'string') return valor

  try {
    const esAbsoluta = /^[A-Za-z][A-Za-z\d+.-]*:\/\//.test(valor) || valor.startsWith('//')
    const url = new URL(valor, 'https://sentry.invalid')
    const sufijo = quitarQueryYFragmento ? '' : `${url.search}${url.hash}`
    return redactarTexto(`${esAbsoluta ? url.origin : ''}${url.pathname}${sufijo}`)
  } catch {
    const urlSinQuery = quitarQueryYFragmento ? valor.split(/[?#]/, 1)[0] : valor
    return redactarTexto(urlSinQuery)
  }
}

function sanearMensajeMiga(miga) {
  if (typeof miga.message !== 'string') return miga.message

  const mensaje = miga.category === 'ui.click'
    ? miga.message.replace(/\[(aria-label|title|name|alt)="[^"]*"\]/g, '[$1]')
    : miga.message

  return redactarTexto(mensaje)
}

export function sanearMigaSentry(miga) {
  if (!miga || CATEGORIAS_DESCARTADAS.has(miga.category)) return null

  const migaSaneada = {
    ...miga,
    ...(typeof miga.message === 'string'
      ? { message: sanearMensajeMiga(miga) }
      : {}),
  }

  if (miga.data) {
    const dataSaneada = {}

    for (const campo of CAMPOS_DATA_PERMITIDOS) {
      if (!(campo in miga.data)) continue

      dataSaneada[campo] = CAMPOS_URL.includes(campo)
        ? sanearUrl(miga.data[campo], CATEGORIAS_CON_URL.has(miga.category))
        : miga.data[campo]
    }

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
      ...(Array.isArray(event.logentry.params)
        ? {
            params: event.logentry.params.map((parametro) =>
              typeof parametro === 'string' ? redactarTexto(parametro) : parametro,
            ),
          }
        : {}),
    }
  }

  if (typeof event.transaction === 'string') {
    eventoSaneado.transaction = redactarTexto(event.transaction)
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
