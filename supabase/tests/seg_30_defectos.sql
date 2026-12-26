-- Casos de los defectos de la tarea A (D1-D3, D0): deben estar en verde. Termina en ROLLBACK.
BEGIN;
\i /tmp/qa/seg_02_lib.sql

-- D1-D3 y D0: cerrados por la tarea B (contrato, punto 10: V5/D1/D2 y S8/D3).
-- D1. El webhook nuevo ya no anota en last_payment_at un cobro rechazado (se prueba en
-- api/mp-webhook.seg.test.js): la fila conserva la fecha del último pago APROBADO, ya vencido.
UPDATE public.users_premium SET tier='pro_power', status='active', current_period_end=now()-interval '90 days',
  last_payment_at=now()-interval '120 days', metadata='{"last_event":"preapproval","mp_status":"authorized"}' WHERE user_id=qa.u('a');
SELECT qa.eq('D1 pago rechazado + preapproval no regala acceso', qa.val('a','select project_has_feature(9001,''team_pulse'')'), 'false');

-- D2. La misma fila tras cancelar conservando tier: fin nulo y último pago aprobado antiguo.
UPDATE public.users_premium SET status='cancelled', current_period_end=NULL, last_payment_at=now()-interval '120 days' WHERE user_id=qa.u('a');
SELECT qa.eq('D2 cancelado con último pago aprobado antiguo, sin acceso', qa.val('a','select project_has_feature(9001,''team_pulse'')'), 'false');

-- D3. A caduca, B reserva, A falla tarde y libera CON SU reserva: la de B sigue.
DELETE FROM public.user_evolutions; DELETE FROM public.evolution_reservations; DELETE FROM public.uso_ia;
SELECT qa.run('svc','select * from reservar_evolucion(9001)');              -- A
CREATE TABLE qa.d3 AS SELECT reserva FROM public.evolution_reservations WHERE project_id=9001;
UPDATE public.evolution_reservations SET reserved_at = now()-interval '16 min';
SELECT qa.run('svc','select * from reservar_evolucion(9001)');              -- B
SELECT qa.run('svc', format('select liberar_evolucion(9001,%L)', reserva)) FROM qa.d3;  -- fallo tardío de A
SELECT qa.eq('D3 liberar de A no suelta la reserva de B', qa.val('svc','select can_generate from reservar_evolucion(9001)'), 'false');

-- D0. Decisión del PO (contrato, punto 10, V5): se mantiene el desvío para Mercado Pago, un mes
-- desde el último cobro APROBADO. Antes se esperaba 'false' (regla literal).
SELECT qa.eq('D0 MP activo con fecha vencida y cobro aprobado reciente sigue activo (decisión del PO)',
  public.plan_vigente('pro_solo','active','2026-01-10T00:00Z','2026-03-01T12:00Z','{}','2026-03-20Z')::text, 'true');

-- D4 (seguridad C, QA). Con Mercado Pago vivo, la baja del Hub llega ANTES que su cobro (reintento):
-- el cobro del Hub se descarta y al acabar lo de Mercado Pago se pierden los días pagados al Hub.
-- El mismo conjunto en orden cobro > baja deja el plan del Hub (pro_power) hasta su fecha.
DELETE FROM public.users_premium WHERE user_id=qa.u('e'); DELETE FROM public.hub_suscripcion_hechos WHERE user_id=qa.u('e');
INSERT INTO public.users_premium(user_id,tier,status,current_period_end,last_payment_at,mp_preapproval_id,metadata)
  VALUES (qa.u('e'),'pro_solo','active', now()+interval '10 days', now()-interval '20 days','pre1','{"provider":"mercadopago","payment_id":1}');
SELECT qa.run('svc', $q$insert into hub_suscripcion_hechos(user_id,evento_id,tipo,suscripcion_id,fecha)
  values(qa.u('e'),'d4b','cancelacion','d4s',now())$q$);
SELECT qa.run('svc', format($q$insert into users_premium(user_id,tier,status,current_period_end,last_payment_at,metadata)
  values(qa.u('e'),'pro_power','active',now()+interval '30 days',%L::timestamptz,%L::jsonb)
  on conflict(user_id) do update set tier=excluded.tier,status=excluded.status,current_period_end=excluded.current_period_end,
    last_payment_at=excluded.last_payment_at,metadata=excluded.metadata$q$, now()-interval '1 hour',
  jsonb_build_object('provider','wompi-hub','hub_evento_id','d4c','last_event','suscripcion.cobrada','hub_suscripcion_id','d4s','hub_fecha',now()-interval '1 hour')));
SELECT qa.eq('D4 baja del Hub antes que su cobro, con MP vivo: se conserva lo pagado al Hub',
  (SELECT concat_ws('/', tier, (current_period_end > now()+interval '25 days')::text) FROM public.users_premium WHERE user_id=qa.u('e')), 'pro_power/true');

\pset tuples_only on
\pset format unaligned
SELECT 'RES|' || etq || '|' || r FROM qa.res ORDER BY n;
ROLLBACK;
