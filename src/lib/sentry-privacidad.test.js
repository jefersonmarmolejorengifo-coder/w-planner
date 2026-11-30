import { describe, it, expect } from 'vitest'
import { redactarTexto, sanearEventoSentry, sanearMigaSentry } from './sentry-privacidad'

// Contrato v4 del saneador de Sentry. Ver contrato-saneador.md.
const CLICK_ES_NULL = false // w-planner: ui.click pasa
const san = (e) => sanearEventoSentry(e)
const miga = (m) => sanearMigaSentry(m)

describe('redactarTexto', () => {
  it('correo -> [correo]', () => {
    expect(redactarTexto('escribe a ana.perez+x@mail.co ya')).toBe('escribe a [correo] ya')
  })

  it.each([
    ['3001234567'],
    ['300 123 4567'],
    ['300-123-4567'],
    ['300.123.4567'],
    ['+57 300 123 4567'],
    ['+573001234567'],
  ])('telefono %s -> [numero]', (tel) => {
    expect(redactarTexto(`Llama al ${tel} hoy`)).toBe('Llama al [numero] hoy')
  })

  it.each([['1.234.567.890'], ['12.345.678']])('cedula %s -> [numero]', (c) => {
    expect(redactarTexto(`cc ${c} fin`)).toBe('cc [numero] fin')
  })

  it('6+ digitos seguidos -> [numero]', () => {
    expect(redactarTexto('pedido 123456 listo')).toBe('pedido [numero] listo')
    expect(redactarTexto('id 98765432101')).toBe('id [numero]')
  })

  it('5 digitos no se tocan', () => {
    expect(redactarTexto('codigo 12345 ok')).toBe('codigo 12345 ok')
  })

  it('token de 24+ chars -> [token]', () => {
    expect(redactarTexto('key abcdEFGH1234_ijkl-5678mnop ok')).toBe('key [token] ok')
    expect(redactarTexto('A'.repeat(40))).toBe('[token]')
  })

  it('23 chars no es token', () => {
    const s = 'abcdefghijklmnopqrstuvw'
    expect(s).toHaveLength(23)
    expect(redactarTexto(s)).toBe(s)
  })

  it('texto normal queda identico', () => {
    const t = 'Error al cargar la lista de oficios en Cali'
    expect(redactarTexto(t)).toBe(t)
  })

  it('cadena vacia no lanza', () => {
    expect(redactarTexto('')).toBe('')
  })

  it('varios patrones en una cadena', () => {
    const r = redactarTexto('a@b.co 3001234567 1.234.567.890')
    expect(r).toBe('[correo] [numero] [numero]')
  })
})

describe('sanearEventoSentry', () => {
  it('evento minimo {} no lanza', () => {
    expect(() => san({})).not.toThrow()
    expect(san({})).toEqual({})
  })

  it('borra user y extra; request solo method', () => {
    const r = san({
      user: { id: '1', email: 'a@b.co' },
      extra: { a: 1 },
      request: { method: 'POST', url: 'https://x.com/a?b=1', headers: { cookie: 'x' }, data: 'x' },
    })
    expect(r.user).toBeUndefined()
    expect(r.extra).toBeUndefined()
    expect(r.request).toEqual({ method: 'POST' })
  })

  it('contexts solo trace, runtime, os, browser', () => {
    const r = san({
      contexts: {
        trace: { trace_id: 't', span_id: 's' },
        runtime: { name: 'node' },
        os: { name: 'win' },
        browser: { name: 'chrome' },
        device: { model: 'x' },
        app: { a: 1 },
        culture: { locale: 'es' },
      },
    })
    expect(Object.keys(r.contexts).sort()).toEqual(['browser', 'os', 'runtime', 'trace'])
  })

  it('redacta message, logentry.message, exception value y breadcrumbs[].message', () => {
    const r = san({
      message: 'hola a@b.co',
      logentry: { message: 'tel 3001234567' },
      exception: { values: [{ type: 'Error', value: 'cc 12.345.678' }] },
      breadcrumbs: [{ category: 'custom', message: 'k abcdEFGH1234_ijkl-5678mnop' }],
    })
    expect(r.message).toBe('hola [correo]')
    expect(r.logentry.message).toBe('tel [numero]')
    expect(r.exception.values[0].value).toBe('cc [numero]')
    expect(r.breadcrumbs[0].message).toBe('k [token]')
  })

  it('campos estructurales intactos', () => {
    const tok = 'abcdEFGH1234_ijkl-5678mnop9' // 24+ chars: NO debe redactarse en estos campos
    const frames = [{ filename: 'app:///' + tok, function: tok, lineno: 12345678, colno: 1 }]
    const r = san({
      event_id: 'a'.repeat(32),
      release: tok,
      environment: 'production',
      timestamp: 1700000000.123456,
      contexts: { trace: { trace_id: 'b'.repeat(32), span_id: 'c'.repeat(16) } },
      exception: { values: [{ type: tok, value: 'x', stacktrace: { frames } }] },
    })
    expect(r.event_id).toBe('a'.repeat(32))
    expect(r.release).toBe(tok)
    expect(r.environment).toBe('production')
    expect(r.timestamp).toBe(1700000000.123456)
    expect(r.contexts.trace.trace_id).toBe('b'.repeat(32))
    expect(r.contexts.trace.span_id).toBe('c'.repeat(16))
    expect(r.exception.values[0].type).toBe(tok)
    expect(r.exception.values[0].stacktrace.frames).toEqual(frames)
  })

  it('faltan subcampos: exception sin values, breadcrumbs vacio, sin message', () => {
    expect(() => san({ exception: {}, breadcrumbs: [], logentry: {} })).not.toThrow()
    expect(() => san({ exception: { values: [{}] }, breadcrumbs: [{}] })).not.toThrow()
  })
})

describe('sanearMigaSentry', () => {
  it('console -> null', () => {
    expect(miga({ category: 'console', message: 'x' })).toBeNull()
  })

  it('ui.input -> null', () => {
    expect(miga({ category: 'ui.input', message: 'x' })).toBeNull()
  })

  it(CLICK_ES_NULL ? 'ui.click -> null' : 'ui.click pasa con message redactado', () => {
    const r = miga({ category: 'ui.click', message: 'div a@b.co' })
    if (CLICK_ES_NULL) expect(r).toBeNull()
    else expect(r).not.toBeNull()
    if (!CLICK_ES_NULL) expect(r.message).toBe('div [correo]')
  })

  it.each(['navigation', 'fetch', 'xhr', 'http'])('%s: url/from/to sin query ni fragmento', (category) => {
    const u = 'https://x.com/a/b?c=1#d'
    const r = miga({ category, data: { url: u, from: u, to: 'https://x.com/z?q=3', method: 'GET', status_code: 200 } })
    expect(r.data.url).toBe('https://x.com/a/b')
    expect(r.data.from).toBe('https://x.com/a/b')
    expect(r.data.to).toBe('https://x.com/z')
    expect(r.data.method).toBe('GET')
    expect(r.data.status_code).toBe(200)
  })

  it('url solo con fragmento y ruta relativa con query', () => {
    expect(miga({ category: 'navigation', data: { from: '/a/b?x=1', to: 'https://x.com/p#frag' } }).data).toEqual({
      from: '/a/b',
      to: 'https://x.com/p',
    })
  })

  it('borra request_body, response_body y body', () => {
    const r = miga({
      category: 'fetch',
      data: { url: 'https://x.com/a', request_body: 'x', response_body: 'y', body: 'z' },
    })
    expect(r.data.request_body).toBeUndefined()
    expect(r.data.response_body).toBeUndefined()
    expect(r.data.body).toBeUndefined()
  })

  it('message pasa por redactarTexto (navigation y otras)', () => {
    expect(miga({ category: 'navigation', message: 'tel 3001234567' }).message).toBe('tel [numero]')
    expect(miga({ category: 'custom', message: 'tel 300 123 4567' }).message).toBe('tel [numero]')
  })

  it('v4.2: data solo url/method/status_code y ruta redactada', () => {
    const r = miga({
      category: 'fetch',
      data: {
        url: 'https://x.com/usuarios/ana@correo.com/tel/3001234567?a=1',
        method: 'GET',
        status_code: 200,
        extra: 'secreto',
        'http.response_content_length': 10,
      },
    })
    expect(r?.data).toEqual({
      url: 'https://x.com/usuarios/[correo]/tel/[numero]',
      method: 'GET',
      status_code: 200,
    })
  })
  it('v4.2: categoria default no conserva claves extra en data', () => {
    const r = miga({ category: 'default', data: { foo: 'bar' } })
    expect(r?.data?.foo).toBeUndefined()
  })
  it('sin data ni message no lanza', () => {
    expect(() => miga({ category: 'fetch' })).not.toThrow()
    expect(() => miga({})).not.toThrow()
  })

  it('categoria otra deja data intacta', () => {
    const r = miga({ category: 'custom', data: { url: 'https://x.com/a?b=1' } })
    expect(r.data.url).toBe('https://x.com/a?b=1')
  })
})
