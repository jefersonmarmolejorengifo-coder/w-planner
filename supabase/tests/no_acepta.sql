-- Quien no acepta los textos (26-dic): la baja que anota api/subscription-portal.js, con
-- service_role, sobre un cobro escrito como lo escribe api/webhooks/hub.js. Imprime las filas
-- que usa api/no-acepta.test.js. Mismo montaje que aceptacion.sh. Termina en ROLLBACK.
\set ON_ERROR_STOP on
BEGIN;
CREATE FUNCTION pg_temp.ok(c boolean, m text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF c IS NOT TRUE THEN RAISE EXCEPTION 'FALLO: %', m; END IF; END $$;
INSERT INTO public.tier_limits (tier, display_name, ia_projects, total_projects, price_cop, sort_order, features, chat_msg_quota)
VALUES ('pro_solo','Pro',1,5,1000,1,'{}',10) ON CONFLICT DO NOTHING;
INSERT INTO auth.users(id, email) VALUES ('00000000-0000-0000-0000-0000000000a1', 'a@qa.test'), ('00000000-0000-0000-0000-0000000000b2', 'b@qa.test');
SET LOCAL ROLE service_role;
INSERT INTO public.users_premium(user_id, tier, status, current_period_end, last_payment_at, metadata)
SELECT u, 'pro_solo', 'active', now() + interval '20 days', now() - interval '10 days',
  jsonb_build_object('provider','wompi-hub','hub_evento_id','e-'||u,'hub_periodo',left((now() - interval '10 days')::text,10),
    'last_event','suscripcion.cobrada','hub_suscripcion_id','s-'||right(u::text,2),'hub_fecha',(now() - interval '10 days')::text)
FROM unnest(ARRAY['00000000-0000-0000-0000-0000000000a1','00000000-0000-0000-0000-0000000000b2']::uuid[]) u;
-- La pausa llega por el aviso del Hub.
INSERT INTO public.hub_suscripcion_hechos(user_id, evento_id, tipo, suscripcion_id, fecha)
VALUES ('00000000-0000-0000-0000-0000000000b2', 'pausa:b2', 'pausa', 's-b2', now());
\echo ANTES
SELECT right(user_id::text,2) AS u, tier, status, current_period_end > now() AS vigente, mp_preapproval_id, metadata->>'baja' AS baja,
  public.hub_sigue_vivo(user_id) AS vivo, public.hub_sigue_vivo(user_id, true) AS vivo_o_pausa FROM public.users_premium ORDER BY 1;
CREATE TEMP TABLE fin AS SELECT user_id, current_period_end AS f FROM public.users_premium;
-- Lo que hace «No acepto» (dos veces) y después el aviso del Hub con el mismo id.
DO $$ BEGIN FOR i IN 1..3 LOOP
  INSERT INTO public.hub_suscripcion_hechos(user_id, evento_id, tipo, suscripcion_id, fecha, datos)
  SELECT user_id, 'subcancel:' || (metadata->>'hub_suscripcion_id'), 'cancelacion', metadata->>'hub_suscripcion_id', now(), '{"motivo":"no_acepta_textos"}'
  FROM public.users_premium ON CONFLICT (user_id, evento_id) DO NOTHING;
END LOOP; END $$;
\echo DESPUES
SELECT right(user_id::text,2) AS u, tier, status, p.current_period_end = fin.f AS misma_fecha, metadata->>'baja' AS baja,
  public.hub_sigue_vivo(user_id) AS vivo, public.hub_sigue_vivo(user_id, true) AS vivo_o_pausa
FROM public.users_premium p JOIN fin USING (user_id) ORDER BY 1;
RESET ROLE;
SELECT pg_temp.ok(NOT public.hub_sigue_vivo(user_id, true) AND status = 'cancelled' AND tier = 'pro_solo', 'baja reflejada ' || user_id)
  FROM public.users_premium;
\echo OK no_acepta
ROLLBACK;
