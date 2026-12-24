-- Avisos del Hub (20261222150000): el mismo conjunto da el mismo plan en cualquier orden y repetido.
-- Los esperados salen del contrato (tarea-seg-B.md y regla-pausa.md). Termina en ROLLBACK.
BEGIN;
\i /tmp/qa/seg_02_lib.sql

CREATE FUNCTION qa.ev(t text, id text, sub text, fecha text, extra jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('t',t,'id',id,'sub',sub,'fecha',fecha) || extra $$;
-- cobro: f = cuándo se cobró; prox = próximo cobro. periodo = fecha UTC del pago, como lo arma el Hub.
CREATE FUNCTION qa.cob(id text, sub text, f text, prox text, tier text DEFAULT 'pro_solo') RETURNS jsonb LANGUAGE sql AS $$
  SELECT qa.ev('cobro', id, sub, f, jsonb_build_object('prox', prox, 'tier', tier)) $$;

-- Escribe en la base lo mismo que api/webhooks/hub.js, con service_role.
CREATE FUNCTION qa.apl(e jsonb) RETURNS void LANGUAGE plpgsql AS $$
DECLARE uid uuid := qa.u('e'); r text; u record; vig boolean;
  tipo text := e->>'t';
BEGIN
  IF tipo = 'cobro' THEN
    r := qa.run('svc', format($q$insert into users_premium(user_id,tier,status,current_period_end,last_payment_at,metadata)
      values(%L,%L,'active',%L::timestamptz,coalesce(%L::timestamptz,now()),%L::jsonb)
      on conflict(user_id) do update set tier=excluded.tier,status=excluded.status,current_period_end=excluded.current_period_end,
        last_payment_at=excluded.last_payment_at,metadata=excluded.metadata$q$,
      uid, e->>'tier', e->>'prox', e->>'fecha',
      jsonb_build_object('provider','wompi-hub','hub_evento_id',e->>'id','hub_periodo',left(e->>'fecha',10),
        'plan_nombre',null,'monto_cop',null,'last_event','suscripcion.cobrada',
        'hub_suscripcion_id',e->'sub','hub_fecha',e->'fecha')));
  ELSE
    IF tipo = 'reembolso' THEN
      SELECT * INTO u FROM public.users_premium WHERE user_id = uid;
      vig := FOUND AND u.metadata->>'hub_evento_id' = e->>'orig' AND coalesce(u.metadata->>'grant','') <> 'comp';
      IF coalesce(vig,false) AND NOT (u.status='cancelled' AND u.tier='free') THEN
        r := qa.run('svc', format($q$update users_premium set tier='free',status='cancelled',
          metadata=metadata||%L::jsonb where user_id=%L and metadata->>'hub_evento_id'=%L$q$,
          jsonb_build_object('last_event','pago.reembolsado','hub_refund_evento_id',e->>'id','reembolsado_en',e->>'fecha'),
          uid, e->>'orig'));
        IF r !~ '^ok' THEN RAISE EXCEPTION 'apl % -> %', e, r; END IF;
        RETURN;
      END IF;
    END IF;
    r := qa.run('svc', format($q$insert into hub_suscripcion_hechos(user_id,evento_id,tipo,suscripcion_id,fecha,evento_original)
      values(%L,%L,%L,%L,%L,%L) on conflict(user_id,evento_id) do nothing$q$,
      uid, e->>'id', tipo, e->>'sub', e->>'fecha', CASE WHEN tipo='reembolso' THEN e->>'orig' END));
  END IF;
  IF r !~ '^ok' THEN RAISE EXCEPTION 'apl % -> %', e, r; END IF;
END $$;

CREATE FUNCTION qa.reset_hub() RETURNS void LANGUAGE sql AS $$
  DELETE FROM public.users_premium WHERE user_id = qa.u('e');
  DELETE FROM public.hub_suscripcion_hechos WHERE user_id = qa.u('e') $$;

CREATE FUNCTION qa.estado() RETURNS text LANGUAGE sql AS $$
  SELECT coalesce((SELECT format('%s/%s/%s/%s', tier, status,
      coalesce(to_char(current_period_end AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS'),'-'), coalesce(metadata->>'baja','-'))
    FROM public.users_premium WHERE user_id = qa.u('e')), 'sin fila') $$;

CREATE FUNCTION qa.perms(n int) RETURNS SETOF int[] LANGUAGE sql AS $$
  WITH RECURSIVE p(a) AS (
    SELECT ARRAY[i] FROM generate_series(1,n) i
    UNION ALL SELECT a || i FROM p, generate_series(1,n) i WHERE i <> ALL(a))
  SELECT a FROM p WHERE cardinality(a) = n $$;

-- Todos los órdenes, cada uno de tres formas: simple, todo repetido al final y cada aviso repetido en el acto.
CREATE FUNCTION qa.caso(etq text, evs jsonb[], want text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE p int[]; i int; modo int; malos jsonb := '{}'; e text; n int := 0;
BEGIN
  FOR p IN SELECT qa.perms(cardinality(evs)) LOOP
    FOR modo IN 1..3 LOOP
      PERFORM qa.reset_hub();
      FOREACH i IN ARRAY p LOOP
        PERFORM qa.apl(evs[i]);
        IF modo = 3 THEN PERFORM qa.apl(evs[i]); END IF;
      END LOOP;
      IF modo = 2 THEN FOREACH i IN ARRAY p LOOP PERFORM qa.apl(evs[i]); END LOOP; END IF;
      e := qa.estado(); n := n + 1;
      IF e <> want THEN malos := jsonb_set(malos, ARRAY[e], to_jsonb(format('orden %s modo %s', p, modo))); END IF;
    END LOOP;
  END LOOP;
  INSERT INTO qa.res(etq, r) VALUES (etq || ' (' || n || ' corridas)',
    CASE WHEN malos = '{}' THEN 'PASA' ELSE 'FALLA: esperado=' || want || ' obtenido=' || malos::text END);
  PERFORM qa.reset_hub();
END $$;

-- Cobro c1 del 1-dic-2027 (periodo hasta 1-ene) y c2 del 1-ene-2028 (hasta 1-feb). Fin = 04:59:59 UTC del día siguiente.
CREATE TABLE qa.k AS SELECT
  qa.cob('c1','s1','2027-12-01T15:00:00Z','2028-01-01T00:00:00Z') c1,
  qa.cob('c2','s1','2028-01-01T15:00:00Z','2028-02-01T00:00:00Z') c2,
  qa.cob('n1','s2','2027-12-10T15:00:00Z','2028-01-10T00:00:00Z','pro_power') n1,
  qa.ev('pausa','p1','s1','2027-12-05T10:00:00Z') p1,
  qa.ev('reactivacion','r1','s1','2027-12-07T10:00:00Z') r1,
  qa.ev('reactivacion','rv','s1','2028-01-05T10:00:00Z') rv,
  qa.ev('cancelacion','b1','s1','2027-12-06T10:00:00Z') b1;
CREATE FUNCTION qa.f1() RETURNS text LANGUAGE sql AS $$ SELECT '2028-01-02 04:59:59' $$;
CREATE FUNCTION qa.f2() RETURNS text LANGUAGE sql AS $$ SELECT '2028-02-02 04:59:59' $$;

SELECT qa.caso('cobro', ARRAY[c1], 'pro_solo/active/'||qa.f1()||'/-') FROM qa.k;
SELECT qa.caso('cobro+pausa', ARRAY[c1,p1], 'pro_solo/cancelled/'||qa.f1()||'/pausa') FROM qa.k;
SELECT qa.caso('cobro+pausa+reactivación vigente', ARRAY[c1,p1,r1], 'pro_solo/active/'||qa.f1()||'/-') FROM qa.k;
SELECT qa.caso('cobro+pausa+reactivación vencida', ARRAY[c1,p1,rv], 'pro_solo/cancelled/'||qa.f1()||'/pausa') FROM qa.k;
SELECT qa.caso('cobro+pausa+reactivación vencida+cobro nuevo', ARRAY[c1,p1,rv,
  qa.cob('c2','s1','2028-01-06T15:00:00Z','2028-02-01T00:00:00Z')], 'pro_solo/active/'||qa.f2()||'/-') FROM qa.k;
SELECT qa.caso('pausa luego baja; reactivar no la deshace', ARRAY[c1,p1,b1,r1], 'pro_solo/cancelled/'||qa.f1()||'/cancelacion') FROM qa.k;
SELECT qa.caso('pausa y baja de la suscripción vieja tras compra nueva', ARRAY[c1,p1,
  qa.ev('cancelacion','b9','s1','2027-12-20T10:00:00Z'), n1], 'pro_power/active/2028-01-11 04:59:59/-') FROM qa.k;
SELECT qa.caso('pausa tardía de la suscripción vieja', ARRAY[c1, n1, qa.ev('pausa','p9','s1','2027-12-25T10:00:00Z')],
  'pro_power/active/2028-01-11 04:59:59/-') FROM qa.k;
SELECT qa.caso('dos cobros, reembolso del viejo', ARRAY[c1,c2,
  qa.ev('reembolso','x1','s1','2028-01-10T10:00:00Z','{"orig":"c1"}')], 'pro_solo/active/'||qa.f2()||'/-') FROM qa.k;
SELECT qa.caso('dos cobros, reembolso del vigente', ARRAY[c1,c2,
  qa.ev('reembolso','x2','s1','2028-01-10T10:00:00Z','{"orig":"c2"}')], 'pro_solo/cancelled/'||qa.f1()||'/reembolso') FROM qa.k;
SELECT qa.caso('cobro y su reembolso', ARRAY[c1, qa.ev('reembolso','x1','s1','2027-12-10T10:00:00Z','{"orig":"c1"}')],
  'free/cancelled/'||qa.f1()||'/reembolso') FROM qa.k;
SELECT qa.caso('reembolso durante la pausa, con reactivación', ARRAY[c1,p1,r1,
  qa.ev('reembolso','x1','s1','2027-12-06T10:00:00Z','{"orig":"c1"}')], 'free/cancelled/'||qa.f1()||'/reembolso') FROM qa.k;
SELECT qa.caso('reembolso de un cobro viejo durante la pausa no corta', ARRAY[c1,c2,
  qa.ev('pausa','p2','s1','2028-01-05T10:00:00Z'), qa.ev('reembolso','x1','s1','2028-01-10T10:00:00Z','{"orig":"c1"}')],
  'pro_solo/cancelled/'||qa.f2()||'/pausa') FROM qa.k;
SELECT qa.caso('cobro sin suscripción, pausa posterior', ARRAY[qa.cob('c1',NULL,'2027-12-01T15:00:00Z','2028-01-01T00:00:00Z'), p1],
  'pro_solo/cancelled/'||qa.f1()||'/pausa') FROM qa.k;
SELECT qa.caso('compra nueva sin suscripción, pausa vieja', ARRAY[qa.cob('c1',NULL,'2027-12-10T15:00:00Z','2028-01-01T00:00:00Z'), p1],
  'pro_solo/active/'||qa.f1()||'/-') FROM qa.k;
SELECT qa.caso('pausa sin fecha', ARRAY[c1, qa.ev('pausa','p0','s1',NULL)], 'pro_solo/cancelled/'||qa.f1()||'/pausa') FROM qa.k;
SELECT qa.caso('empate pausa/reactivación: gana reactivación (id mayor)', ARRAY[c1, qa.ev('pausa','e1','s1','2027-12-05T10:00:00Z'),
  qa.ev('reactivacion','e2','s1','2027-12-05T10:00:00Z')], 'pro_solo/active/'||qa.f1()||'/-') FROM qa.k;
SELECT qa.caso('empate pausa/reactivación: gana pausa (id mayor)', ARRAY[c1, qa.ev('pausa','e2','s1','2027-12-05T10:00:00Z'),
  qa.ev('reactivacion','e1','s1','2027-12-05T10:00:00Z')], 'pro_solo/cancelled/'||qa.f1()||'/pausa') FROM qa.k;
SELECT qa.caso('pausa, reactivación, pausa', ARRAY[c1,p1,r1, qa.ev('pausa','p3','s1','2027-12-09T10:00:00Z')],
  'pro_solo/cancelled/'||qa.f1()||'/pausa') FROM qa.k;
SELECT qa.caso('cobro anterior que llega tras la pausa no la levanta', ARRAY[c1,c2, qa.ev('pausa','p2','s1','2028-01-05T10:00:00Z')],
  'pro_solo/cancelled/'||qa.f2()||'/pausa') FROM qa.k;
SELECT qa.caso('cobro sin fecha de fin + pausa: un mes desde el cobro', ARRAY[qa.cob('c1','s1','2027-12-01T15:00:00Z',NULL), p1],
  'pro_solo/cancelled/'||qa.f1()||'/pausa') FROM qa.k;
SELECT qa.caso('cinco avisos: dos cobros, pausa, reactivación, reembolso del vigente', ARRAY[c1,c2,
  qa.ev('pausa','p2','s1','2028-01-05T10:00:00Z'), qa.ev('reactivacion','r2','s1','2028-01-07T10:00:00Z'),
  qa.ev('reembolso','x2','s1','2028-01-10T10:00:00Z','{"orig":"c2"}')], 'pro_solo/cancelled/'||qa.f1()||'/pausa') FROM qa.k;  -- reactivó con lo que queda (c1) ya vencido

-- Pausa hecha pocas horas después de pagar. 01:00 UTC = 8 p. m. del 1-dic en Colombia.
SELECT qa.caso('pausa 1 h después de un pago de la tarde (hora UTC ya del día siguiente)', ARRAY[
  qa.cob('c1','s1','2027-12-02T01:00:00Z','2028-01-02T01:00:00Z'), qa.ev('pausa','p1','s1','2027-12-02T02:00:00Z')],
  'pro_solo/cancelled/'||qa.f1()||'/pausa');
SELECT qa.caso('pausa 1 h después de un pago de mediodía', ARRAY[
  qa.cob('c1','s1','2027-12-01T17:00:00Z','2028-01-01T00:00:00Z'), qa.ev('pausa','p1','s1','2027-12-01T18:00:00Z')],
  'pro_solo/cancelled/'||qa.f1()||'/pausa');

-- ── Lo que la pausa no toca ──
SELECT qa.reset_hub();
INSERT INTO public.users_premium(user_id,tier,status,metadata) VALUES (qa.u('e'),'pro_power','active','{"provider":"wompi-hub","grant":"comp","hub_suscripcion_id":"s1"}');
SELECT qa.apl(p1), qa.apl(b1) FROM qa.k;
SELECT qa.eq('cortesía: pausa y baja no la tocan', qa.estado(), 'pro_power/active/-/-');
SELECT qa.reset_hub();
INSERT INTO public.users_premium(user_id,tier,status,current_period_end,metadata) VALUES (qa.u('e'),'pro_power','active','2028-03-01Z','{}');
SELECT qa.apl(p1) FROM qa.k;
SELECT qa.eq('plan puesto a mano: la pausa no lo toca', qa.estado(), 'pro_power/active/2028-03-01 00:00:00/-');
SELECT qa.reset_hub();
INSERT INTO public.users_premium(user_id,tier,status,current_period_end,mp_preapproval_id,metadata) VALUES (qa.u('e'),'pro_power','active','2028-03-01Z','mp1','{"provider":"mercadopago"}');
SELECT qa.apl(p1), qa.apl(b1) FROM qa.k;
SELECT qa.eq('Mercado Pago: avisos del Hub no la tocan', qa.estado(), 'pro_power/active/2028-03-01 00:00:00/-');
SELECT qa.apl(qa.cob('old','s1','2020-01-01T15:00:00Z','2020-02-01T00:00:00Z'));
SELECT qa.eq('cobro del Hub atrasado no quita un plan vivo de Mercado Pago', qa.estado(), 'pro_power/active/2028-03-01 00:00:00/-');
SELECT qa.reset_hub();

-- ── Aviso sin usuario: aparcado y aplicado al llegar el cobro ──
INSERT INTO public.hub_eventos_sin_resolver(evento_id,evento_tipo,payload) VALUES
  ('pk1','suscripcion.pausada','{"suscripcion_id":"s1","fecha":"2027-12-05T10:00:00Z"}'),
  ('pk2','suscripcion.pausada','{"suscripcion_id":"s1","fecha":"2027-12-06T10:00:00Z","motivo":"morosidad"}');
SELECT qa.apl(c1) FROM qa.k;
SELECT qa.eq('aparcada: se aplica con el cobro', qa.estado(), 'pro_solo/cancelled/'||qa.f1()||'/pausa');
SELECT qa.eq('aparcada por mora: no se aplica', (SELECT count(*)::text FROM public.hub_suscripcion_hechos WHERE evento_id='pk2'), '0');
SELECT qa.reset_hub();

-- ── Permisos ──
SELECT qa.eq('hechos cerrados a '||q||': '||s, left(qa.run(q,s),5), '42501')
FROM unnest(ARRAY['anon','a']) q, unnest(ARRAY['select * from hub_suscripcion_hechos',
  'insert into hub_suscripcion_hechos(user_id,evento_id,tipo) values(qa.u(''a''),''z'',''pausa'')',
  'select * from hub_plan_proyectado(qa.u(''a''))']) s;
-- ── Fin de periodo: medianoche en Colombia ──
SELECT qa.eq('hub_fin_periodo '||i, to_char(public.hub_fin_periodo(i::timestamptz) AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS'), w)
FROM (VALUES ('2028-01-01T00:00:00Z','2028-01-02 04:59:59'), ('2028-01-01T04:59:59Z','2028-01-01 04:59:59'),
  ('2028-01-01T05:00:00Z','2028-01-01 04:59:59'), ('2028-01-01T05:00:01Z','2028-01-02 04:59:59')) t(i,w);

\pset tuples_only on
\pset format unaligned
SELECT 'RES|' || etq || '|' || r FROM qa.res WHERE r LIKE 'PASA' OR r LIKE 'FALLA%' ORDER BY n;
ROLLBACK;
