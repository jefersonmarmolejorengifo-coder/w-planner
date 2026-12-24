-- Seguridad E, D-6: retros_pendientes calcula el plan una vez por dueño. 2.000 tableros con IA y 20.000 sprints:
-- menos de 3 s con planes activos y con vencidos, y el mismo resultado que la función anterior. Termina en ROLLBACK.
BEGIN;
\i /tmp/qa/seg_02_lib.sql

-- La función anterior (un plan_actual y un project_has_feature por tablero), solo como referencia.
CREATE FUNCTION qa.retros_ref(p_dias integer, p_limite integer) RETURNS TABLE(sprint_id bigint, motivo text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $f$
  WITH candidatos AS MATERIALIZED (
    SELECT p.id, p.owner_id FROM public.projects p
    JOIN LATERAL public.plan_actual(p.owner_id) up ON up.tier <> 'free'
    WHERE p.ia_enabled AND public.plan_vigente(up.tier, up.status, up.current_period_end, up.last_payment_at, up.metadata)
  ),
  tableros AS MATERIALIZED (SELECT c.id, c.owner_id FROM candidatos c WHERE public.project_has_feature(c.id, 'team_pulse')),
  por_abrir AS (
    SELECT s.id, s.status, s.end_date, row_number() OVER (PARTITION BY t.owner_id ORDER BY s.end_date, s.id) AS turno
    FROM tableros t CROSS JOIN (SELECT (now() AT TIME ZONE 'America/Bogota')::date AS hoy) f
    CROSS JOIN LATERAL (
      SELECT x.id, x.status, x.end_date FROM public.sprints x
      WHERE x.project_id = t.id AND x.end_date >= f.hoy - p_dias AND (x.status = 'closed' OR x.end_date <= f.hoy - 3)
        AND NOT EXISTS (SELECT 1 FROM public.sprint_retro_periods r WHERE r.sprint_id = x.id)
      ORDER BY x.end_date, x.id LIMIT 3) s
  )
  SELECT a.id, CASE WHEN a.status = 'closed' THEN 'sprint_closed' ELSE 'end_date_passed' END
  FROM por_abrir a ORDER BY a.turno, a.end_date, a.id LIMIT p_limite
$f$;
GRANT EXECUTE ON FUNCTION qa.retros_ref(integer, integer) TO service_role;

CREATE FUNCTION qa.dueno(g int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$ SELECT ('e0000000-0000-0000-0000-' || lpad(g::text, 12, '0'))::uuid $$;
INSERT INTO auth.users(id, email) SELECT qa.dueno(g), 'd' || g || '@qa.test' FROM generate_series(1,2000) g;
INSERT INTO public.projects(id,name,description,config,owner_id,ia_enabled)
  SELECT 20000+g, 'p', 'd', '{}', qa.dueno(g), true FROM generate_series(1,2000) g;
INSERT INTO public.sprints(id,project_id,name,status,end_date) OVERRIDING SYSTEM VALUE
  SELECT 300000+g, 20001 + (g % 2000), 's', 'closed', current_date - 1 - (g % 20) FROM generate_series(1,20000) g;
ANALYZE public.projects; ANALYZE public.sprints;

CREATE FUNCTION qa.mp_todos(pagado interval, hasta interval) RETURNS void LANGUAGE sql AS $$
  DELETE FROM public.users_premium WHERE user_id::text LIKE 'e0000000-%';
  DELETE FROM public.hub_suscripcion_hechos WHERE user_id::text LIKE 'e0000000-%';
  INSERT INTO public.users_premium(user_id,tier,status,current_period_end,last_payment_at,mp_preapproval_id,metadata)
  SELECT qa.dueno(g), 'pro_power', 'active', now() + hasta, now() + pagado, 'pre' || g, '{"provider":"mercadopago"}' FROM generate_series(1,2000) g $$;
-- Un cobro del Hub como lo escribe api/webhooks/hub.js.
CREATE FUNCTION qa.hub_todos(pagado interval, hasta interval) RETURNS void LANGUAGE sql AS $$
  INSERT INTO public.users_premium(user_id,tier,status,current_period_end,last_payment_at,metadata)
  SELECT qa.dueno(g), 'pro_power', 'active', now() + hasta, now() + pagado, jsonb_build_object('provider','wompi-hub','hub_evento_id','h'||g||hasta,
    'hub_suscripcion_id','s'||g,'last_event','suscripcion.cobrada','hub_fecha',now() + pagado) FROM generate_series(1,2000) g
  ON CONFLICT (user_id) DO UPDATE SET tier=excluded.tier,status=excluded.status,current_period_end=excluded.current_period_end,
    last_payment_at=excluded.last_payment_at,metadata=excluded.metadata $$;
CREATE FUNCTION qa.medir(etq text, quiere_filas boolean) RETURNS void LANGUAGE plpgsql AS $$
DECLARE t timestamptz; corto numeric; todo numeric; n int; dif int; BEGIN
  ANALYZE public.users_premium;
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  SET LOCAL ROLE service_role;
  t := clock_timestamp(); PERFORM * FROM public.retros_pendientes(30,10); corto := extract(epoch FROM clock_timestamp() - t) * 1000;
  t := clock_timestamp(); SELECT count(*) INTO n FROM public.retros_pendientes(30,100000); todo := extract(epoch FROM clock_timestamp() - t) * 1000;
  SELECT count(*) INTO dif FROM (
    (SELECT * FROM public.retros_pendientes(30,100000) EXCEPT ALL SELECT * FROM qa.retros_ref(30,100000))
    UNION ALL (SELECT * FROM qa.retros_ref(30,100000) EXCEPT ALL SELECT * FROM public.retros_pendientes(30,100000))) x;
  RESET ROLE;
  RAISE WARNING 'D-6 %: % filas, % ms (límite 10) y % ms (todas)', etq, n, round(corto), round(todo);
  PERFORM qa.eq('D-6 ' || etq || ': mismo resultado', dif::text, '0');
  PERFORM qa.eq('D-6 ' || etq || ': menos de 3 s', (greatest(corto, todo) < 3000)::text, 'true');
  PERFORM qa.eq('D-6 ' || etq || ': hay filas', (n > 0)::text, quiere_filas::text);
END $$;

SELECT qa.mp_todos('-5 days', '25 days'); SELECT qa.medir('MP activos', true);
SELECT qa.mp_todos('-90 days', '-60 days'); SELECT qa.medir('MP vencidos', false);
SELECT qa.mp_todos('-90 days', '-60 days'); SELECT qa.hub_todos('-1 day', '29 days'); SELECT qa.medir('Hub activos sobre MP vencido', true);
SELECT qa.mp_todos('-90 days', '-60 days'); SELECT qa.hub_todos('-90 days', '-60 days'); SELECT qa.medir('Hub vencidos', false);
SELECT qa.mp_todos('-5 days', '25 days'); SELECT qa.hub_todos('-1 day', '29 days'); SELECT qa.medir('las dos vías a la vez', true);
-- Cupo excedido (tres tableros de un Pro Solo, sin team_pulse; diez de un Pro Power con cupo 8) y cortesía.
SELECT qa.mp_todos('-5 days', '25 days');
UPDATE public.projects SET owner_id = qa.dueno(1) WHERE id BETWEEN 20001 AND 20010;
UPDATE public.projects SET owner_id = qa.dueno(11) WHERE id BETWEEN 20011 AND 20013;
UPDATE public.users_premium SET tier = 'pro_solo' WHERE user_id = qa.dueno(11);
UPDATE public.users_premium SET tier = 'pro_power', current_period_end = NULL, mp_preapproval_id = NULL, metadata = '{"grant":"comp"}' WHERE user_id = qa.dueno(14);
SELECT qa.medir('cupo excedido y cortesía', true);

\pset tuples_only on
\pset format unaligned
SELECT 'RES|' || etq || '|' || r FROM qa.res ORDER BY n;
ROLLBACK;
