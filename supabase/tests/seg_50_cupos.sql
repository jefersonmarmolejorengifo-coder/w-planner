-- V1-V4: tablero sin dueño, cupo de IA tras bajar de plan y topes por dueño. Termina en ROLLBACK.
BEGIN;
\i /tmp/qa/seg_02_lib.sql
INSERT INTO public.users_premium(user_id,tier,status) VALUES (qa.u('a'),'pro_power','active')
  ON CONFLICT (user_id) DO UPDATE SET tier='pro_power', status='active', current_period_end=NULL, metadata='{}';
UPDATE public.projects SET ia_enabled=false WHERE owner_id=qa.u('a');
INSERT INTO public.projects(id,name,description,config,owner_id) VALUES (9010,'t3','d','{}',qa.u('a'));
SELECT qa.run('a','select set_project_ia_enabled(9001,true)');
SELECT qa.run('a','select set_project_ia_enabled(9002,true)');
SELECT qa.run('a','select set_project_ia_enabled(9010,true)');
CREATE FUNCTION qa.ia() RETURNS text LANGUAGE sql AS $$
  SELECT string_agg(CASE WHEN public.proyecto_con_ia(i) THEN '1' ELSE '0' END, '' ORDER BY o)
  FROM unnest(ARRAY[9001,9002,9010]) WITH ORDINALITY t(i,o) $$;

-- V1
SELECT qa.eq('V1 tablero sin dueño no se toma', qa.run(q,'select set_project_ia_enabled(9003,true)'), '42501') FROM unnest(ARRAY['b','c']) q;
SELECT qa.eq('V1 tablero sin dueño sin IA aunque esté encendido', public.proyecto_con_ia(9003)::text, 'false');
-- V2
SELECT qa.eq('V2 plan grande: los tres', qa.ia(), '111');
UPDATE public.users_premium SET tier='pro_solo' WHERE user_id=qa.u('a');
SELECT qa.eq('V2 al bajar siguen los dos activados antes', qa.ia(), '110');
SELECT qa.eq('V2 sin apagar filas', (SELECT count(*)::text FROM public.projects WHERE owner_id=qa.u('a') AND ia_enabled), '3');
SELECT qa.eq('V2 el excedente no da IA', qa.val('a','select user_can_use_ia_on_project(9010)'), 'false');
SELECT qa.eq('V2 el excedente no da chat', qa.val('a','select project_can_use_chat(9010)'), 'false');
SELECT qa.run('a','select set_project_ia_enabled(9001,false)');
SELECT qa.eq('V2 al liberar un hueco vuelve el tercero', qa.ia(), '011');
SELECT qa.run('a','select set_project_ia_enabled(9001,true)');
SELECT qa.eq('V2 reactivado pasa al final de la cola', qa.ia(), '011');

-- V3 chat: la cuota es del dueño, no del tablero
UPDATE public.users_premium SET tier='pro_power' WHERE user_id=qa.u('a');
DELETE FROM public.chat_uso_duenio;
INSERT INTO public.chat_uso_duenio VALUES (qa.u('a'), date_trunc('month',now())::date, 99, now());
SELECT qa.eq('V3 último mensaje del mes', qa.val('svc','select project_chat_consume_quota(9001)->>''allowed'''), 'true');
SELECT qa.eq('V3 otro tablero del mismo dueño ya sin cuota', qa.val('svc','select project_chat_consume_quota(9002)->>''allowed'''), 'false');
INSERT INTO public.projects(id,name,description,config,owner_id,ia_enabled) VALUES (9011,'nuevo','d','{}',qa.u('a'),true);
SELECT qa.eq('V3 tablero recreado no estrena cuota', qa.val('svc','select project_chat_consume_quota(9011)->>''allowed'''), 'false');
SELECT qa.run('svc','select project_chat_release_quota(9002)');
SELECT qa.eq('V3 devolver libera uno para el dueño', qa.val('a','select project_chat_quota_remaining(9001)->>''remaining'''), '1');
SELECT qa.eq('V3 consumir/devolver cerrado al usuario: '||f, left(qa.run('a',format('select %s(9001)',f)),5), '42501')
FROM unnest(ARRAY['project_chat_consume_quota','project_chat_release_quota']) f;
DELETE FROM public.projects WHERE id=9011;

-- V3 informes: topes por tablero/día y por dueño
UPDATE public.users_premium SET tier='pro_solo' WHERE user_id=qa.u('a');   -- cupo 2: IA en 9002 y 9010
DELETE FROM public.uso_ia;
CREATE FUNCTION qa.inf(p int, t text) RETURNS text LANGUAGE sql AS $$
  SELECT qa.val('svc', format('select coalesce(reservar_informe(%s,%L)->>''motivo'',''ok'')', p, t)) $$;
SELECT qa.eq('informe: tablero sin cupo', qa.inf(9001,'weekly_po'), 'sin_plan');
SELECT qa.eq('informe: sin dueño', qa.inf(9003,'weekly_po'), 'sin_plan');
SELECT qa.eq('informe: primero', qa.inf(9002,'weekly_po'), 'ok');
SELECT qa.eq('informe: segundo el mismo día', qa.inf(9002,'weekly_po'), 'tope_diario');
UPDATE public.uso_ia SET estado='fallido' WHERE project_id=9002;
SELECT qa.eq('informe: reintento 2', qa.inf(9002,'weekly_po'), 'ok'); UPDATE public.uso_ia SET estado='fallido' WHERE project_id=9002;
SELECT qa.eq('informe: reintento 3', qa.inf(9002,'weekly_po'), 'ok'); UPDATE public.uso_ia SET estado='fallido' WHERE project_id=9002;
SELECT qa.eq('informe: cuarto intento', qa.inf(9002,'weekly_po'), 'tope_reintentos');
DELETE FROM public.uso_ia;
INSERT INTO public.uso_ia(owner_id,project_id,clase,creado_en)
  SELECT qa.u('a'), p, 'cron:weekly_po', now()-interval '3 days' FROM unnest(ARRAY[9002,9010]) p;
SELECT qa.eq('informe: mover el día no da turnos (tope del dueño)', qa.inf(9002,'weekly_po'), 'tope_periodo');
DELETE FROM public.projects WHERE id=9010;
INSERT INTO public.projects(id,name,description,config,owner_id,ia_enabled) VALUES (9012,'re','d','{}',qa.u('a'),true);
SELECT qa.eq('informe: recrear el tablero no da turnos', qa.inf(9012,'weekly_po'), 'tope_periodo');
SELECT qa.eq('informe: otro tipo tiene su tope', qa.inf(9012,'monthly_team'), 'ok');
UPDATE public.uso_ia SET creado_en = now()-interval '8 days' WHERE clase='cron:weekly_po';
SELECT qa.eq('informe: a los 8 días hay turno', qa.inf(9012,'weekly_po'), 'ok');
SELECT qa.eq('informe cerrado al usuario', left(qa.run('a','select reservar_informe(9002,''scrum'')'),5), '42501');

-- V3 evolutivo: tantos por dueño como tableros con IA admite el plan, aunque se recreen
DELETE FROM public.uso_ia; DELETE FROM public.user_evolutions; DELETE FROM public.evolution_reservations;
CREATE FUNCTION qa.evo(p int) RETURNS text LANGUAGE sql AS $$
  SELECT qa.val('svc', format('select can_generate from reservar_evolucion(%s)', p)) $$;
CREATE FUNCTION qa.cons(p int) RETURNS text LANGUAGE sql AS $$
  SELECT qa.run('svc', format('select consumir_evolucion(%s, reserva) from evolution_reservations where project_id=%s', p, p)) $$;
SELECT qa.eq('evolutivo: tablero 1', qa.evo(9002), 'true'); SELECT qa.cons(9002);
SELECT qa.eq('evolutivo: tablero 2', qa.evo(9012), 'true'); SELECT qa.cons(9012);
DELETE FROM public.projects WHERE id=9012;
INSERT INTO public.projects(id,name,description,config,owner_id,ia_enabled) VALUES (9013,'re2','d','{}',qa.u('a'),true);
SELECT qa.eq('evolutivo: recrear el tablero no da turno', qa.evo(9013), 'false');
UPDATE public.uso_ia SET creado_en = now()-interval '60 days';
SELECT qa.eq('evolutivo: a los 60 días', qa.evo(9013), 'true');

-- consumir/liberar identifican su reserva
DELETE FROM public.uso_ia; DELETE FROM public.evolution_reservations;
SELECT qa.evo(9002);
CREATE TABLE qa.rA AS SELECT reserva FROM public.evolution_reservations WHERE project_id=9002;
UPDATE public.evolution_reservations SET reserved_at = now()-interval '16 min';
SELECT qa.evo(9002);
CREATE TABLE qa.rB AS SELECT reserva FROM public.evolution_reservations WHERE project_id=9002;
SELECT qa.run('svc', format('select liberar_evolucion(9002,%L)', reserva)) FROM qa.rA;
SELECT qa.eq('liberar ajena no suelta la propia de B', (SELECT reserva::text FROM public.evolution_reservations WHERE project_id=9002), (SELECT reserva::text FROM qa.rB));
SELECT qa.run('svc', format('select liberar_evolucion(9002,%L)', reserva)) FROM qa.rB;
SELECT qa.eq('liberar la propia sí', qa.evo(9002), 'true');

-- retros_pendientes: solo service_role
SELECT qa.eq('retros_pendientes cerrada a '||q, left(qa.run(q,'select * from retros_pendientes(30,10)'),5), '42501') FROM unnest(ARRAY['anon','a']) q;
SELECT qa.eq('retros_pendientes service_role', left(qa.run('svc','select * from retros_pendientes(30,10)'),2), 'ok');
\pset tuples_only on
\pset format unaligned
SELECT 'RES|' || etq || '|' || r FROM qa.res WHERE r LIKE 'PASA' OR r LIKE 'FALLA%' ORDER BY n;
ROLLBACK;
