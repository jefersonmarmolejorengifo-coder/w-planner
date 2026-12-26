// api/cron-tiempos.test.js
//
// Los tiempos de api/cron.js deben caber en el maxDuration declarado en vercel.json.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { CRON_MAX_MS, GENERACION_TIMEOUT_MS, PRESUPUESTO_MS } from './cron.js';

const { functions } = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));

describe('tiempos del cron', () => {
  it('constantes del contrato', () => {
    expect([CRON_MAX_MS, GENERACION_TIMEOUT_MS, PRESUPUESTO_MS]).toEqual([300_000, 180_000, 90_000]);
  });

  it('CRON_MAX_MS coincide con maxDuration de vercel.json', () => {
    expect(functions['api/cron.js'].maxDuration).toBe(CRON_MAX_MS / 1000);
  });

  it('el último informe que empieza termina con 30 s de margen', () => {
    expect(PRESUPUESTO_MS + GENERACION_TIMEOUT_MS).toBeLessThanOrEqual(CRON_MAX_MS - 30_000);
  });

  it('send-report sigue en 60 s', () => {
    expect(functions['api/send-report.js'].maxDuration).toBe(60);
  });
});
