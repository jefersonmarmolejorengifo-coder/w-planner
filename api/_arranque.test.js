// Vercel carga las funciones sin require(ESM): una dependencia solo-ESM pedida con
// require() tumba la función al arrancar (ERR_REQUIRE_ESM). Se reproduce en un hijo.
import { it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const api = import.meta.dirname;

it('todos los endpoints arrancan sin require(ESM)', () => {
  const archivos = [
    ...readdirSync(api).filter((f) => f.endsWith('.js') && !f.endsWith('.test.js')),
    'webhooks/hub.js',
  ];
  expect(archivos.length).toBeGreaterThan(10);
  const hijo = `
    const fallos = []; let n = 0;
    for (const u of ${JSON.stringify(archivos.map((f) => pathToFileURL(join(api, f)).href))}) {
      try { await import(u); n++; } catch (e) { fallos.push(u.split('/api/')[1] + ': ' + (e.code || e.message)); }
    }
    process.stdout.write('@@' + JSON.stringify({ n, fallos }), () => process.exit(0));
  `;
  const salida = execFileSync(process.execPath, ['--no-experimental-require-module', '--input-type=module', '-e', hijo], {
    env: { SystemRoot: process.env.SystemRoot, VITE_SUPABASE_URL: 'http://127.0.0.1:9' },
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect(JSON.parse(salida.split('@@')[1])).toEqual({ n: archivos.length, fallos: [] });
}, 90_000);
