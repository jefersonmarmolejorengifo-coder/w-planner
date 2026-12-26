-- Contrato de la migración 20261222140000. Se corre sobre la base ya migrada. Termina en ROLLBACK.
BEGIN;
\i /tmp/qa/seg_02_lib.sql

-- Día de Colombia desplazado n días; `h` = como lo guardó el Hub (00:00 UTC de ese día).
CREATE FUNCTION qa.h(n int) RETURNS timestamptz LANGUAGE sql AS $$
  SELECT (((now() AT TIME ZONE 'America/Bogota')::date + n)::timestamp) AT TIME ZONE 'UTC' $$;

-- ── S4: límites exactos ──
CREATE FUNCTION qa.v(etq text, tier text, st text, fin text, pago text, meta text, ahora text, want boolean)
RETURNS void LANGUAGE sql AS $$
  SELECT qa.eq('plan_vigente ' || etq,
    public.plan_vigente(tier, st, fin::timestamptz, pago::timestamptz, meta::jsonb, ahora::timestamptz)::text, want::text) $$;
SELECT qa.v('sin fecha activo','pro_solo','active',NULL,NULL,NULL,'2030-01-01Z',true);
SELECT qa.v('status nulo sin fecha','pro_solo',NULL,NULL,NULL,NULL,'2030-01-01Z',true);
SELECT qa.v('Hub 00:00Z, último minuto pagado (cancelado)','pro_solo','cancelled','2026-03-10T00:00Z',NULL,'{"provider":"wompi-hub"}','2026-03-10T23:59:59-05',true);
SELECT qa.v('Hub 00:00Z, medianoche siguiente','pro_solo','cancelled','2026-03-10T00:00Z',NULL,'{"provider":"wompi-hub"}','2026-03-11T00:00:00-05',false);
SELECT qa.v('hora con zona: 02:00Z es el día anterior','pro_solo','cancelled','2026-03-10T02:00Z',NULL,NULL,'2026-03-10T00:00:00-05',false);
SELECT qa.v('gracia: último segundo','pro_solo','active','2026-03-10T00:00Z',NULL,'{"provider":"wompi-hub"}','2026-03-17T23:59:59-05',true);
SELECT qa.v('gracia: agotada','pro_solo','active','2026-03-10T00:00Z',NULL,'{"provider":"wompi-hub"}','2026-03-18T00:00:00-05',false);
SELECT qa.v('cancelado sin gracia','pro_solo','cancelled','2026-03-10T00:00Z',NULL,NULL,'2026-03-12T12:00Z',false);
SELECT qa.v('cancelado fin nulo: un mes del último pago','pro_solo','cancelled',NULL,'2026-03-10T15:00Z',NULL,'2026-04-10T23:59:59-05',true);
SELECT qa.v('cancelado fin nulo: mes agotado','pro_solo','cancelled',NULL,'2026-03-10T15:00Z',NULL,'2026-04-11T00:00:00-05',false);
SELECT qa.v('cancelado sin fecha ni pago','pro_solo','cancelled',NULL,NULL,NULL,'2026-01-01Z',false);
SELECT qa.v('reembolsado','free','cancelled','2030-01-01Z','2030-01-01Z',NULL,'2026-01-01Z',false);
SELECT qa.v('reembolsado con marca comp','free','cancelled','2030-01-01Z',NULL,'{"grant":"comp"}','2026-01-01Z',false);
SELECT qa.v('cortesía activa vencida','pro_solo','active','2020-01-01Z',NULL,'{"grant":"comp"}','2026-01-01Z',true);
SELECT qa.v('past_due','pro_solo','past_due','2030-01-01Z',NULL,NULL,'2026-01-01Z',false);
SELECT qa.v('pending','pro_solo','pending',NULL,NULL,NULL,'2026-01-01Z',false);
SELECT qa.v('MP activo que dejó de pagar','pro_solo','active','2026-01-10T00:00Z','2026-01-01T12:00Z','{}','2026-03-20Z',false);
SELECT qa.v('Hub ignora last_payment_at','pro_solo','active','2026-01-10T00:00Z','2026-03-01T12:00Z','{"provider":"wompi-hub"}','2026-03-20Z',false);

-- ── S4: todas las funciones que leen el plan ──
-- esperado: vig = da acceso; st = status que devuelve user_ia_capacity; tier devuelto
CREATE FUNCTION qa.esc(etq text, tier text, st text, fin timestamptz, pago timestamptz, meta jsonb,
                       vig boolean, want_tier text, want_st text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF etq = 'sin fila' THEN
    DELETE FROM public.users_premium WHERE user_id = qa.u('a');
  ELSE
    INSERT INTO public.users_premium(user_id,tier,status,current_period_end,last_payment_at,metadata)
    VALUES (qa.u('a'),tier,st,fin,pago,coalesce(meta,'{}'))
    ON CONFLICT (user_id) DO UPDATE SET tier=excluded.tier,status=excluded.status,
      current_period_end=excluded.current_period_end,last_payment_at=excluded.last_payment_at,metadata=excluded.metadata;
  END IF;
  PERFORM qa.eq(etq||': project_has_feature', qa.val('a','select project_has_feature(9001,''team_pulse'')'), vig::text);
  PERFORM qa.eq(etq||': user_can_use_ia_on_project', qa.val('b','select user_can_use_ia_on_project(9001)'), vig::text);
  PERFORM qa.eq(etq||': project_can_use_chat', qa.val('a','select project_can_use_chat(9001)'), vig::text);
  PERFORM qa.eq(etq||': project_can_use_evolutivo', qa.val('a','select project_can_use_evolutivo(9001)'), vig::text);
  PERFORM qa.eq(etq||': chat_quota_remaining', qa.val('a','select project_chat_quota_remaining(9001)->>''quota'''), CASE WHEN vig THEN '100' ELSE '0' END);
  PERFORM qa.eq(etq||': user_ia_capacity', qa.val('a','select tier||''/''||status||''/''||can_enable_more from user_ia_capacity()'),
                want_tier||'/'||want_st||'/'||vig::text);
  PERFORM qa.eq(etq||': set_project_ia_enabled', left(qa.run('a','select set_project_ia_enabled(9002,true)'),2), CASE WHEN vig THEN 'ok' ELSE 'P0' END);
  PERFORM qa.run('a','select set_project_ia_enabled(9002,false)');
  -- enforce_project_limit: el dueño ya tiene 2 tableros (free admite 1, pro_power 14)
  PERFORM qa.eq(etq||': enforce_project_limit', qa.run('a','select create_project_secure(''lim'',''d'',''{}'')'), CASE WHEN vig THEN 'ok 1' ELSE 'P0001' END);
  DELETE FROM public.projects WHERE name = 'lim';
END $$;
SELECT qa.esc('activo sin fecha','pro_power','active',NULL,NULL,NULL,true,'pro_power','active');
SELECT qa.esc('activo vencido hace 6','pro_power','active',qa.h(-6),NULL,'{"provider":"wompi-hub"}',true,'pro_power','active');
SELECT qa.esc('activo vencido hace 7','pro_power','active',qa.h(-7),NULL,'{"provider":"wompi-hub"}',true,'pro_power','active');
SELECT qa.esc('activo vencido hace 8','pro_power','active',qa.h(-8),NULL,'{"provider":"wompi-hub"}',false,'free','past_due');
SELECT qa.esc('cancelado último día pagado','pro_power','cancelled',qa.h(0),NULL,'{"provider":"wompi-hub"}',true,'pro_power','active');
SELECT qa.esc('cancelado venció ayer','pro_power','cancelled',qa.h(-1),NULL,'{"provider":"wompi-hub"}',false,'free','cancelled');
SELECT qa.esc('cancelado fin nulo, pago hace 20 días','pro_power','cancelled',NULL,now()-interval '20 days',NULL,true,'pro_power','active');
SELECT qa.esc('cancelado fin nulo, pago hace 40 días','pro_power','cancelled',NULL,now()-interval '40 days',NULL,false,'free','cancelled');
SELECT qa.esc('reembolsado','free','cancelled',qa.h(20),now(),'{"provider":"wompi-hub"}',false,'free','cancelled');
SELECT qa.esc('past_due real','pro_power','past_due',qa.h(20),now(),NULL,false,'pro_power','past_due');
SELECT qa.esc('sin fila',NULL,NULL,NULL,NULL,NULL,false,'free','active');
SELECT qa.eq('capacity de otro usuario: cero filas', qa.run('c','select * from user_ia_capacity(qa.u(''a''))'), 'ok 0');
SELECT qa.eq('ajeno: project_has_feature', qa.val('c','select project_has_feature(9001,''team_pulse'')'), 'false');
SELECT qa.eq('proyecto sin dueño: sin IA', qa.val('b','select user_can_use_ia_on_project(9003)'), 'false');
SELECT qa.eq('proyecto sin dueño: cupo 0', qa.val('b','select project_chat_quota_remaining(9003)->>''quota'''), '0');
SELECT qa.eq('invitado sin user_id ve el proyecto', qa.run('d','select * from projects where id=9001'), 'ok 1');
SELECT qa.eq('lectores de users_premium sin plan_vigente',
  (SELECT coalesce(string_agg(proname, ',' ORDER BY proname),'') FROM pg_proc
    WHERE pronamespace='public'::regnamespace AND prosrc ILIKE '%users_premium%' AND prosrc NOT ILIKE '%plan_vigente%'),
  'admin_set_user_plan,conservar_prueba_legal,hub_aplicar_hecho');  -- ninguna decide acceso: hub_aplicar_hecho escribe la fila y conservar_prueba_legal solo mira si hubo pagos
DELETE FROM public.users_premium WHERE user_id = qa.u('a');
INSERT INTO public.users_premium(user_id,tier,status) VALUES (qa.u('a'),'pro_power','active');

-- ── S6: matriz de columnas de projects ──
SELECT qa.eq('projects UPDATE '||c, qa.run('a', format('update projects set %s where id=9001', s)), w)
FROM (VALUES
  ('name','name=''x''','42501'), ('description','description=''x''','42501'), ('ia_enabled','ia_enabled=false','42501'),
  ('owner_id','owner_id=qa.u(''b'')','42501'), ('invite_code','invite_code=''zz''','42501'),
  ('created_at','created_at=now()','42501'), ('id','id=9999','42501'), ('config','config=''{}''','ok 1')) t(c,s,w);
SELECT qa.eq('projects INSERT '||c, qa.run('e', format('insert into projects(name,%s) values(''x'',%s)', c, v)), w)
FROM (VALUES
  ('ia_enabled','true','42501'), ('invite_code','''zz''','42501'), ('created_at','now()','42501'), ('id','9999','42501')) t(c,v,w);
SELECT qa.eq('projects INSERT owner ajeno', qa.run('e','insert into projects(name,owner_id) values(''x'',qa.u(''a''))'), '42501');
SELECT qa.eq('projects INSERT sin dueño', qa.run('e','insert into projects(name) values(''x'')'), '42501');
SELECT qa.eq('projects UPDATE por miembro', qa.run('b','update projects set config=''{}'' where id=9001'), 'ok 0');

-- ── S3: last_sent en las dos tablas ──
SELECT qa.run('svc','update email_config set last_sent=NULL where id=7001');
SELECT qa.run('svc','update report_configs set last_sent=NULL where id=6001');
CREATE FUNCTION qa.ls(tabla text, id int, expr text) RETURNS text LANGUAGE sql AS $$
  SELECT qa.run('a', format('update %I set last_sent=%s where id=%s', tabla, expr, id)) $$;
CREATE FUNCTION qa.ts(tabla text, expr text) RETURNS text LANGUAGE sql AS $$
  SELECT CASE WHEN tabla='email_config'
    THEN format('to_char((%s) at time zone ''utc'',''YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'')', expr) ELSE expr END $$;
DO $$
DECLARE t record;
BEGIN
  FOR t IN SELECT * FROM (VALUES ('email_config',7001),('report_configs',6001)) x(tabla,id) LOOP
    PERFORM qa.eq(t.tabla||' +6 min', qa.ls(t.tabla,t.id,qa.ts(t.tabla,'now()+interval ''6 min''')), '22023');
    PERFORM qa.eq(t.tabla||' +4 min se acepta', qa.ls(t.tabla,t.id,qa.ts(t.tabla,'now()+interval ''4 min''')), 'ok 1');
    PERFORM qa.eq(t.tabla||' guarda hora del servidor',
      qa.val('svc', format('select abs(extract(epoch from last_sent::timestamptz-now()))<1 from %I where id=%s',t.tabla,t.id)), 'true');
    PERFORM qa.eq(t.tabla||' nulo', qa.ls(t.tabla,t.id,'NULL'), '42501');
    PERFORM qa.eq(t.tabla||' retroceso', qa.ls(t.tabla,t.id,qa.ts(t.tabla,'now()-interval ''1 day''')), '22023');
    PERFORM qa.eq(t.tabla||' infinity', qa.ls(t.tabla,t.id,'''infinity'''), '22023');
    PERFORM qa.eq(t.tabla||' -infinity', qa.ls(t.tabla,t.id,'''-infinity'''), '22023');
    PERFORM qa.eq(t.tabla||' texto inválido', qa.ls(t.tabla,t.id,'''no-es-fecha'''), '22007');
    PERFORM qa.eq(t.tabla||' borrar fila', qa.run('a', format('delete from %I where id=%s',t.tabla,t.id)), '42501');
    PERFORM qa.eq(t.tabla||' mover de proyecto', qa.run('a', format('update %I set project_id=9002 where id=%s',t.tabla,t.id)), '42501');
    PERFORM qa.eq(t.tabla||' miembro no toca', qa.run('b', format('update %I set last_sent=NULL where id=%s',t.tabla,t.id)), 'ok 0');
    PERFORM qa.eq(t.tabla||' service_role puede poner pasado', qa.run('svc', format('update %I set last_sent=%L where id=%s',t.tabla,'2020-01-01T00:00:00.000Z',t.id)), 'ok 1');
    PERFORM qa.eq(t.tabla||' service_role puede poner nulo', qa.run('svc', format('update %I set last_sent=NULL where id=%s',t.tabla,t.id)), 'ok 1');
  END LOOP;
END $$;
SELECT qa.run('svc','update email_config set last_sent=''ayer por la tarde'' where id=7001');
SELECT qa.eq('email_config heredado ilegible: guardar sin tocar la marca', qa.run('a','update email_config set send_hour=9 where id=7001'), 'ok 1');
SELECT qa.eq('email_config heredado ilegible: marca manual', qa.ls('email_config',7001,qa.ts('email_config','now()')), 'ok 1');
SELECT qa.run('svc','update email_config set last_sent=''2999-01-01T00:00:00.000Z'' where id=7001');
SELECT qa.eq('email_config marca futura heredada: marca manual', qa.ls('email_config',7001,qa.ts('email_config','now()')), 'ok 1');
SELECT qa.eq('report_configs marca futura heredada: marca manual', qa.ls('report_configs',6002,'now()'), 'ok 1');
SELECT qa.eq('report_configs cambiar report_type', qa.run('a','update report_configs set report_type=''monthly_team'' where id=6001'), '42501');
SELECT qa.run('a','insert into report_configs(project_id,report_type,last_sent) values(9002,''scrum'',''2001-01-01'')');
SELECT qa.eq('report_configs alta con marca vieja se sustituye por la hora',
  (SELECT (last_sent > now()-interval '1 min')::text FROM public.report_configs WHERE project_id=9002 AND report_type='scrum'), 'true');

-- ── B2: is_super_user ──
SELECT qa.eq('super: miembro se lo pone', qa.run('b','update participants set is_super_user=true where id=8002'), '42501');
SELECT qa.run('a','update participants set is_super_user=true where id=8002');
SELECT qa.eq('super: dueño lo pone', (SELECT is_super_user::text FROM public.participants WHERE id=8002), 'true');
SELECT qa.eq('super: miembro se lo quita', qa.run('b','update participants set is_super_user=false where id=8002'), '42501');
SELECT qa.eq('super: miembro se lo pone a NULL', qa.run('b','update participants set is_super_user=NULL where id=8002'), '42501');
SELECT qa.eq('super: miembro guarda sin cambiarlo', qa.run('b','update participants set name=''n'', is_super_user=true where id=8002'), 'ok 1');
SELECT qa.eq('super: miembro mueve su ficha a otro tablero', qa.run('b','update participants set project_id=9003 where id=8002'), '42501');
SELECT qa.run('d','insert into participants(id,name,is_super_user,project_id,auth_user_id,email) values(8200,''I'',true,9001,qa.u(''d''),''invited@qa.test'')');
SELECT qa.eq('super: alta propia de invitado queda en false', (SELECT is_super_user::text FROM public.participants WHERE id=8200), 'false');
SELECT qa.run('b','insert into participants(id,name,is_super_user,project_id,auth_user_id) values(8201,''M3'',true,9003,qa.u(''b''))');
SELECT qa.eq('super: tablero sin dueño queda en false', (SELECT is_super_user::text FROM public.participants WHERE id=8201), 'false');

-- ── S8 (una sesión; la concurrencia va en el guion) ──
DELETE FROM public.user_evolutions; DELETE FROM public.evolution_reservations;
CREATE FUNCTION qa.res_(p int) RETURNS text LANGUAGE sql AS $$
  SELECT qa.val('svc', format('select can_generate from reservar_evolucion(%s)', p)) $$;
SELECT qa.eq('reserva: primera', qa.res_(9001), 'true');
SELECT qa.eq('reserva: segunda', qa.res_(9001), 'false');
UPDATE public.evolution_reservations SET reserved_at = now()-interval '14 min';
SELECT qa.eq('reserva: a los 14 min sigue', qa.res_(9001), 'false');
UPDATE public.evolution_reservations SET reserved_at = now()-interval '15 min';
SELECT qa.eq('reserva: a los 15 min caduca', qa.res_(9001), 'true');
SELECT qa.run('svc','select liberar_evolucion(9001)');
SELECT qa.eq('reserva: tras liberar', qa.res_(9001), 'true');
SELECT qa.run('svc','select consumir_evolucion(9001)');
SELECT qa.eq('reserva: tras consumir', qa.res_(9001), 'false');
SELECT qa.eq('can_generate_evolution cuenta la consumida', qa.val('a','select can_generate from can_generate_evolution(9001)'), 'false');
SELECT qa.run('svc','select liberar_evolucion(9001)');
SELECT qa.eq('liberar no borra una consumida', qa.res_(9001), 'false');
UPDATE public.evolution_reservations SET consumed_at = now()-interval '60 days';
SELECT qa.eq('reserva: a los 60 días', qa.res_(9001), 'true');
DELETE FROM public.evolution_reservations;
INSERT INTO public.user_evolutions(project_id,period_start,period_end,generated_at) VALUES (9001,current_date-60,current_date,now()-interval '59 days');
SELECT qa.eq('reserva: guardada hace 59 días', qa.res_(9001), 'false');
SELECT qa.eq('reserva: proyecto inexistente', qa.res_(123456), 'ERR 23503');
SELECT qa.eq(f||' cerrada a '||q, left(qa.run(q, format('select %s(9001)', f)),5), '42501')
FROM unnest(ARRAY['reservar_evolucion','consumir_evolucion','liberar_evolucion','evolucion_disponible']) f,
     unnest(ARRAY['anon','a']) q;
SELECT qa.eq('tabla de reservas cerrada', qa.run('a','select * from evolution_reservations'), '42501');

-- ── B1 ──
SELECT qa.eq('definer ejecutables por anon',
  (SELECT coalesce(string_agg(proname,',' ORDER BY proname),'') FROM pg_proc WHERE pronamespace='public'::regnamespace
    AND prosecdef AND has_function_privilege('anon',oid,'execute')), '');
SELECT qa.eq('definer ejecutables por authenticated',
  (SELECT string_agg(proname,',' ORDER BY proname COLLATE "C") FROM pg_proc WHERE pronamespace='public'::regnamespace
    AND prosecdef AND has_function_privilege('authenticated',oid,'execute')),
  'can_generate_evolution,check_rate_limit,claim_task_id,create_project_secure,has_project_role,is_project_member,is_project_owner,join_project_by_invite_code,my_role_in_project,owner_boards_overview,participant_days_active,project_can_use_chat,project_can_use_evolutivo,project_chat_quota_remaining,project_has_feature,project_members_with_role,set_project_ia_enabled,set_project_member_role,sprint_retro_pending_for_user,sync_my_name_across_projects,team_pulse_for_project,user_can_use_ia_on_project,user_ia_capacity,whoami_diag');
SELECT qa.eq('funciones usadas por políticas/defaults/vistas que authenticated no puede ejecutar',
  (SELECT coalesce(string_agg(DISTINCT p.proname,','),'') FROM pg_depend d JOIN pg_proc p ON p.oid=d.refobjid
    WHERE d.refclassid='pg_proc'::regclass AND p.pronamespace='public'::regnamespace
      AND d.classid IN ('pg_policy'::regclass,'pg_attrdef'::regclass,'pg_rewrite'::regclass)
      AND NOT has_function_privilege('authenticated',p.oid,'execute')), '');
SELECT qa.eq('admin_user_plans '||q, qa.run(q,'select * from admin_user_plans'), '42501') FROM unnest(ARRAY['anon','a']) q;
CREATE FUNCTION public.qa_nueva() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'select 1';
SELECT qa.eq('función nueva cerrada a '||r, has_function_privilege(r,'public.qa_nueva()','execute')::text, 'false')
FROM unnest(ARRAY['anon','authenticated']) r;
SELECT qa.eq('función nueva abierta a service_role', has_function_privilege('service_role','public.qa_nueva()','execute')::text, 'true');

-- ── Índices ──
SELECT qa.eq('índice '||i, (to_regclass('public.'||i) IS NOT NULL)::text, 'true')
FROM unnest(ARRAY['project_members_user_id_idx','project_members_email_lower_idx','projects_owner_id_idx']) i;

\pset tuples_only on
\pset format unaligned
SELECT 'RES|' || etq || '|' || r FROM qa.res WHERE r LIKE 'PASA' OR r LIKE 'FALLA%' ORDER BY n;
ROLLBACK;
