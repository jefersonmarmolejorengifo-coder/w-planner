import { describe, it, expect } from 'vitest';
import { JSDOM } from 'jsdom';
import { sanitizeReportHtml, sanitizeRichHtml } from './_email.js';

const DOC = '<!doctype html>';
const X = '<img src=x onerror=1><script>1</script><svg onload=1></svg><iframe src=x></iframe><a href="javascript:1">j</a>';

// Lee la salida como un navegador y devuelve todo lo ejecutable.
const peligros = (html) =>
  [...new JSDOM(html).window.document.querySelectorAll('*')].flatMap((el) => [
    ...(['script', 'img', 'svg', 'iframe'].includes(el.localName) ? [el.localName] : []),
    ...[...el.attributes]
      .filter((a) => a.name.startsWith('on') || (a.name === 'href' && /^javascript:/i.test(a.value.replace(/\s/g, "").trim())))
      .map((a) => `${el.localName}[${a.name}]`),
  ]);

const CIERRES = ['/>', ' x=">">', '\n>', '\f>', '\t>', '\r>', ' >', '//>', '/ x>', '/<x>', '\0>', '\v>', '\u00a0>', ' x=\'>\'>', '/x=">">'];
const TAGS = ['style', 'STYLE', 'sTyLe', 'title', 'textarea', 'xmp', 'noscript', 'noembed', 'noframes', 'iframe', 'plaintext', 'script'];

const casos = [
  ...TAGS.flatMap((t) => CIERRES.flatMap((c) => [`<${t}></${t}${c}${X}`, `antes<${t}>a{}</${t}${c}${X}</${t}>`])),
  ...['style', 'title'].flatMap((t) => [
    `<${t}></${t}`, `<${t}></${t} x="`, `<${t}></${t}/${X}`, `<${t}>${X}`,
    `<div><${t}><${t}></${t}/></div>${X}`,
    `<${t}></a</${t}/>${X}`,
    `<${t}></x </${t}/>${X}`,
    `<a title="</${t}/>">t</a>${X}`,
  ]),
  `<!-->${X}`, `<!--->${X}`, `<!-- --!>${X}`, `<!--</style/>-->${X}`, `<style><!--</style/>${X}`,
  `<style></style/><!-->${X}-->`, `<!x </style/>${X}`, `</ ${X}`, `<p></p/ x=">">${X}`,
];

casos.push(
  `</style/ a="<img onerror=1>">${X}`, `<style></style/ a="<img src=x onerror=1>">`, `<style></a<style/></style/>${X}`,
  `<style></style\0/>${X}`, `<style></style\t\f\r/ >${X}`, `<<style></style/ >/style>${X}`, `<style><</style/ >/style/>${X}`,
  `<</a />img src=x onerror=1>`, `<style></</a />style>${X}`,
);
// Combinaciones deterministas de trozos hostiles (semilla fija).
const TROZOS = ['<', '</', '/', ' ', '>', '"', "'", '=', '\0', '\t', '\f', '\r', '!--', '-->', 'a', 'style', 'title', '<style>', '</style', '<a title=', '<img src=x onerror=1>', 'script>'];
let semilla = 1;
const azar = (n) => (semilla = (semilla * 48271) % 2147483647) % n;
for (let i = 0; i < 1000; i++) casos.push(Array.from({ length: 3 + azar(12) }, () => TROZOS[azar(TROZOS.length)]).join(''));

describe.each([
  ['sanitizeReportHtml', (h) => sanitizeReportHtml(DOC + h)],
  ['sanitizeRichHtml', sanitizeRichHtml],
])('%s: cierres raros', (_n, fn) => {
  it('ningún caso deja nada ejecutable para el navegador', () => {
    const fallan = casos.filter((c) => peligros(fn(c)).length).map((c) => JSON.stringify(c));
    expect(fallan).toEqual([]);
  }, 60_000);

  it('deja intacto un informe normal', () => {
    const informe =
      '<html><head><meta charset="utf-8"><title>Informe</title><style>.a > b { color: #333; }</style></head>' +
      '<body><h1 style="color:#333">Semana 1</h1><table cellpadding="4"><tbody><tr><td align="left">5 &lt; 6 &amp; 7 &gt; 2</td></tr></tbody></table>' +
      '<ul><li><a href="https://x.co/a?b=1&amp;c=2">ver</a></li></ul><p>a<br />b</p></body></html>';
    const dom = (h) => new JSDOM(h).window.document.documentElement.outerHTML;
    expect(dom(fn(informe))).toBe(dom(DOC + informe));
  });

  it.each(['</a', '</a ', '</a/', '</', '<//////', '</a<', '<</a ', '</a"', '</style ', ' ', '/'])('280 KB de %j no se cuelga', (trozo) => {
    for (const h of [trozo.repeat(Math.floor(280_000 / trozo.length)), '</a' + trozo.repeat(Math.floor(280_000 / trozo.length)), '</' + 'a'.repeat(280_000) + trozo]) {
      const t0 = performance.now();
      try { fn(h); } catch (e) { expect(e.status).toBe(413); } // 413: escapar "<" puede superar el límite
      expect(performance.now() - t0).toBeLessThan(3000);
    }
  }, 60_000);
});
