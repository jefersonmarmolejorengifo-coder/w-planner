-- Seguridad C en la base: B-4 (20.000 sprints ajenos) y B-8 a B-11. Termina en ROLLBACK.
BEGIN;
\i /tmp/qa/seg_02_lib.sql

-- Lo que escribe api/webhooks/hub.js, con service_role.
CREATE FUNCTION qa.cobro(id text, sub text, f text, prox text, tier text DEFAULT 'pro_solo') RETURNS void LANGUAGE plpgsql AS $$
DECLARE r text; BEGIN
  r := qa.run('svc', format($q$insert into users_premium(user_id,tier,status,current_period_end,last_payment_at,metadata)
    values(%L,%L,'active',%L::timestamptz,%L::timestamptz,%L::jsonb)
    on conflict(user_id) do update set tier=excluded.tier,status=excluded.status,current_period_end=excluded.current_period_end,
      last_payment_at=excluded.last_payment_at,metadata=excluded.metadata$q$, qa.u('e'), tier, prox, f,
    jsonb_build_object('provider','wompi-hub','hub_evento_id',id,'hub_periodo',left(f,10),'last_event','suscripcion.cobrada',
      'hub_suscripcion_id',sub,'hub_fecha',f)));
  IF r !~ '^ok' THEN RAISE EXCEPTION 'cobro % -> %', id, r; END IF;
END $$;
CREATE FUNCTION qa.hecho(id text, t text, sub text, f text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE r text; BEGIN
  r := qa.run('svc', format($q$insert into hub_suscripcion_hechos(user_id,evento_id,tipo,suscripcion_id,fecha)
    values(%L,%L,%L,%L,%L) on conflict(user_id,evento_id) do nothing$q$, qa.u('e'), id, t, sub, f));
  IF r !~ '^ok' THEN RAISE EXCEPTION 'hecho % -> %', id, r; END IF;
END $$;
-- El UPDATE de reembolso de api/webhooks/hub.js.
CREATE FUNCTION qa.devolver(orig text) RETURNS text LANGUAGE sql AS $$
  SELECT qa.run('svc', format($q$update users_premium set tier='free',status='cancelled',
    metadata=metadata||%L::jsonb where user_id=%L and metadata->>'hub_evento_id'=%L$q$,
    jsonb_build_object('last_event','pago.reembolsado','hub_refund_evento_id','refund:'||orig,'reembolsado_en',now()), qa.u('e'), orig)) $$;
CREATE FUNCTION qa.reset() RETURNS void LANGUAGE sql AS $$
  DELETE FROM public.users_premium WHERE user_id = qa.u('e');
  DELETE FROM public.hub_suscripcion_hechos WHERE user_id = qa.u('e') $$;
CREATE FUNCTION qa.ver() RETURNS text LANGUAGE sql AS $$
  SELECT coalesce((SELECT format('%s/%s/%s', tier, status, coalesce(mp_preapproval_id,'-'))
    FROM public.users_premium WHERE user_id = qa.u('e')), 'sin fila') $$;
CREATE FUNCTION qa.fin() RETURNS text LANGUAGE sql AS $$
  SELECT coalesce(to_char(current_period_end AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS'),'sin vencimiento')
  FROM public.users_premium WHERE user_id = qa.u('e') $$;
CREATE FUNCTION qa.cortesia(extra jsonb) RETURNS void LANGUAGE sql AS $$
  INSERT INTO public.users_premium(user_id,tier,status,metadata)
  VALUES (qa.u('e'),'pro_power','active', '{"grant":"comp"}'::jsonb || extra) $$;

-- B-8: un cobro viejo y vencido del Hub no quita una cortesía, haya sido la fila del Hub o no.
SELECT qa.reset(); SELECT qa.cortesia('{"provider":"wompi-hub","hub_evento_id":"c0","hub_suscripcion_id":"s0"}');
SELECT qa.cobro('c1','s1','2020-01-01T15:00:00Z','2020-02-01T00:00:00Z');
SELECT qa.eq('B-8 cortesía sobre fila del Hub', qa.ver(), 'pro_power/active/-');
SELECT qa.cobro('c1','s1','2020-01-01T15:00:00Z','2020-02-01T00:00:00Z');
SELECT qa.eq('B-8 cortesía sobre fila del Hub, aviso repetido', qa.ver(), 'pro_power/active/-');
SELECT qa.hecho('p1','pausa','s1','2027-01-01T00:00:00Z'), qa.hecho('b1','cancelacion','s1','2027-01-02T00:00:00Z');
SELECT qa.eq('B-8 cortesía: pausa y baja no la tocan', qa.ver(), 'pro_power/active/-');
SELECT qa.reset(); SELECT qa.cortesia('{}');
SELECT qa.cobro('c1','s1','2020-01-01T15:00:00Z','2020-02-01T00:00:00Z');
SELECT qa.eq('B-8 cortesía simple', qa.ver(), 'pro_power/active/-');

-- B-9: cobro sin fecha de fin + pausa + reactivación da un mes en cualquier orden y con repetidos.
CREATE FUNCTION qa.b9() RETURNS text LANGUAGE plpgsql AS $$
DECLARE o text; x text; vistos jsonb := '{}'; BEGIN
  FOREACH o IN ARRAY ARRAY['cpr','crp','pcr','prc','rcp','rpc','cprcpr','ccpprr','rrppcc'] LOOP
    PERFORM qa.reset();
    FOREACH x IN ARRAY string_to_array(o, NULL) LOOP
      IF x = 'c' THEN PERFORM qa.cobro('c1','s1','2027-12-01T15:00:00Z',NULL);
      ELSIF x = 'p' THEN PERFORM qa.hecho('p1','pausa','s1','2027-12-05T00:00:00Z');
      ELSE PERFORM qa.hecho('r1','reactivacion','s1','2027-12-06T00:00:00Z'); END IF;
    END LOOP;
    vistos := jsonb_set(vistos, ARRAY[qa.ver() || ' ' || qa.fin()], to_jsonb(o));
  END LOOP;
  RETURN (SELECT string_agg(k, ' | ') FROM jsonb_object_keys(vistos) k);
END $$;
SELECT qa.eq('B-9 sin fecha de fin, 9 órdenes', qa.b9(), 'pro_solo/active/- 2028-01-02 04:59:59');

-- B-10: entre cobros vivos manda el más reciente, aunque el viejo llegue más lejos.
SELECT qa.reset();
SELECT qa.cobro('anual','s1','2027-01-01T15:00:00Z','2028-01-01T00:00:00Z','pro_solo');
SELECT qa.cobro('mes','s2','2027-06-01T15:00:00Z','2027-07-01T00:00:00Z','pro_power');
SELECT qa.eq('B-10 anual y luego mensual superior', qa.ver(), 'pro_power/active/-');
SELECT qa.reset();
SELECT qa.cobro('mes','s2','2027-06-01T15:00:00Z','2027-07-01T00:00:00Z','pro_power');
SELECT qa.cobro('anual','s1','2027-01-01T15:00:00Z','2028-01-01T00:00:00Z','pro_solo');
SELECT qa.eq('B-10 en orden inverso', qa.ver(), 'pro_power/active/-');

-- B-11: devolver el cobro del Hub con Mercado Pago vigente debajo devuelve ese plan.
CREATE FUNCTION qa.mp() RETURNS void LANGUAGE sql AS $$
  SELECT qa.reset();
  INSERT INTO public.users_premium(user_id,tier,status,current_period_end,last_payment_at,mp_preapproval_id,metadata)
  VALUES (qa.u('e'),'pro_power','active', now() + interval '25 days', now() - interval '5 days','pre1',
          '{"provider":"mercadopago","payment_id":1,"mp_status":"approved"}') $$;
SELECT qa.mp(); SELECT qa.cobro('h1','s1',to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'),to_char(now() + interval '1 month','YYYY-MM-DD'),'pro_solo');
SELECT qa.eq('B-11 el Hub queda encima', qa.ver(), 'pro_solo/active/pre1');
SELECT qa.devolver('h1');
SELECT qa.eq('B-11 devuelto: vuelve Mercado Pago', qa.ver(), 'pro_power/active/pre1');
SELECT qa.eq('B-11 devuelto: proveedor y sin mp_debajo',
  (SELECT concat_ws('/', metadata->>'provider', coalesce(metadata->>'mp_debajo','-')) FROM public.users_premium WHERE user_id=qa.u('e')), 'mercadopago/-');
SELECT qa.eq('B-11 el cliente conserva el acceso',
  (SELECT plan_vigente(tier,status,current_period_end,last_payment_at,metadata)::text FROM public.users_premium WHERE user_id=qa.u('e')), 'true');
SELECT qa.mp(); SELECT qa.cobro('h1','s1','2020-01-01T15:00:00Z','2020-02-01T00:00:00Z');
SELECT qa.eq('Un cobro viejo del Hub no quita Mercado Pago vigente', qa.ver(), 'pro_power/active/pre1');
SELECT qa.reset();

-- B-4: 20.000 sprints de una cuenta gratis y 3.000 de otro tablero con plan.
INSERT INTO public.users_premium(user_id,tier,status) VALUES (qa.u('e'),'free','active');
INSERT INTO public.projects(id,name,description,config,owner_id,ia_enabled) VALUES (9800,'ajeno','d','{}',qa.u('e'),true);
INSERT INTO public.sprints(id,project_id,name,status) OVERRIDING SYSTEM VALUE SELECT 100000+g,9800,'x','closed' FROM generate_series(1,20000) g;
INSERT INTO public.sprints(id,project_id,name,status) OVERRIDING SYSTEM VALUE SELECT 200000+g,9001,'y','closed' FROM generate_series(1,3000) g;
UPDATE public.sprints SET end_date = current_date - 5 WHERE id >= 100000;
ANALYZE public.sprints;
-- El tablero con plan, fijado aquí: los guiones anteriores dejan datos distintos.
DELETE FROM public.users_premium WHERE user_id = qa.u('a');
INSERT INTO public.users_premium(user_id,tier,status) VALUES (qa.u('a'),'pro_power','active');
UPDATE public.projects SET ia_enabled = true, ia_enabled_at = NULL WHERE id = 9001;
SELECT qa.eq('B-4 el tablero de prueba tiene pulso de equipo', qa.val('svc', $q$select public.project_has_feature(9001,'team_pulse')::text$q$), 'true');
CREATE FUNCTION qa.b4() RETURNS text LANGUAGE plpgsql AS $$
DECLARE t timestamptz := clock_timestamp(); total int; ajenos int; ms numeric; BEGIN
  -- Como lo llama el cron: con service_role (sin JWT no vería ningún tablero).
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  SET LOCAL ROLE service_role;
  SELECT count(*), count(*) FILTER (WHERE sprint_id BETWEEN 100001 AND 120000) INTO total, ajenos FROM public.retros_pendientes(30,10);
  RESET ROLE;
  ms := extract(epoch FROM clock_timestamp() - t) * 1000;
  RAISE WARNING 'B-4: % filas en % ms', total, round(ms);
  RETURN format('%s/%s/%s', total, ajenos, ms < 1000);
END $$;
SELECT qa.eq('B-4 solo tableros con plan, 3 por tablero, < 1 s', qa.b4(), '3/0/t');

\pset tuples_only on
\pset format unaligned
SELECT 'RES|' || etq || '|' || r FROM qa.res ORDER BY n;
ROLLBACK;
