-- WP-04: aceptación legal sobre el SQL real. Salida: RES|caso|PASA o FALLA. Lo corre aceptacion.sh. Como supabase_admin, para asumir cada rol.
\pset format unaligned
\pset tuples_only on
\set a '00000000-0000-0000-0000-0000000000a1'
\set b '00000000-0000-0000-0000-0000000000b2'
create schema qa;
grant usage on schema qa to public;
create function qa.ok(caso text, v boolean) returns text language sql as $$ select 'RES|'||caso||'|'||case when v then 'PASA' else 'FALLA' end $$;
-- Corre como el rol vigente: solo vale el rechazo por permisos.
create function qa.niega(caso text, q text) returns text language plpgsql as $$
begin execute q; return qa.ok(caso, false);
exception when insufficient_privilege then return qa.ok(caso, true);
          when others then return 'RES|'||caso||'|FALLA '||sqlstate||' '||sqlerrm; end $$;
grant execute on all functions in schema qa to public;
insert into auth.users (id, email) values (:'a', 'a@qa.test'), (:'b', 'b@qa.test');

select qa.ok('corte: 23:59:59 de Colombia rige la anterior', (select ruta from textos_legales_vigentes('2027-01-09 23:59:59-05')) = '/anterior');
select qa.ok('corte: 00:00 de Colombia rige la nueva', (select version||ruta from textos_legales_vigentes('2027-01-10 00:00:00-05')) = '2027-01-10');
select qa.ok('corte: medianoche UTC todavía no', (select ruta from textos_legales_vigentes('2027-01-10 00:00:00+00')) = '/anterior');
select version as v from textos_legales_vigentes() \gset

set role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', :'a', 'role', 'authenticated')::text, false) \g /dev/null
select qa.ok('cuenta sin filas: no aceptada', mi_aceptacion_legal()->>'aceptada' = 'false');
select qa.ok('versión inventada no guarda', aceptar_textos_legales('1999-01-01')->>'aceptada' = 'false');
select qa.ok('versión futura no guarda', aceptar_textos_legales('2099-01-01')->>'aceptada' = 'false');
select qa.ok('versión nula no guarda', aceptar_textos_legales(null)->>'aceptada' = 'false');
select qa.ok('nada quedó escrito', (select count(*) from aceptaciones_legales) = 0);
select qa.ok('aceptar la vigente', aceptar_textos_legales(:'v')->>'aceptada' = 'true');
select aceptado_en as antes from aceptaciones_legales where documento = 'terminos' \gset
select pg_sleep(1) \g /dev/null
select qa.ok('repetir sigue aceptada', aceptar_textos_legales(:'v')->>'aceptada' = 'true');
select qa.ok('repetir no cambia la fecha ni duplica', (select count(*) = 2 and count(*) filter (where aceptado_en = :'antes') = 2 from aceptaciones_legales));
select qa.ok('filas correctas', (select string_agg(documento||' '||version||' '||correo||' '||user_id||' '||(conservar_hasta is null), ',' order by documento) from aceptaciones_legales)
  = format('terminos %s a@qa.test %s true,tratamiento-datos %s a@qa.test %s true', :'v', :'a', :'v', :'a'));
select qa.niega('authenticated no inserta', $q$insert into public.aceptaciones_legales(user_id,correo,documento,version) values ('00000000-0000-0000-0000-0000000000a1','x','terminos','z')$q$);
select qa.niega('authenticated no cambia', $q$update public.aceptaciones_legales set aceptado_en = '2000-01-01'$q$);
select qa.niega('authenticated no borra', 'delete from public.aceptaciones_legales');
select qa.niega('authenticated no vacía', 'truncate public.aceptaciones_legales');
select qa.niega('authenticated no llama la función del trigger', 'select public.conservar_prueba_legal()');
select set_config('request.jwt.claims', json_build_object('sub', :'b', 'role', 'authenticated')::text, false) \g /dev/null
select qa.ok('otra cuenta no lee la ajena', (select count(*) from aceptaciones_legales) = 0);
select qa.ok('otra cuenta sigue sin aceptar', mi_aceptacion_legal()->>'aceptada' = 'false');
reset role;

set role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', false) \g /dev/null
select qa.niega('anon no lee', 'select * from public.aceptaciones_legales');
select qa.niega('anon no acepta', $q$select public.aceptar_textos_legales('2026-07-18')$q$);
select qa.niega('anon no consulta', 'select public.mi_aceptacion_legal()');
select qa.niega('anon no inserta', $q$insert into public.aceptaciones_legales(user_id,correo,documento,version) values ('00000000-0000-0000-0000-0000000000a1','x','terminos','z')$q$);
reset role;
set role service_role;
select qa.niega('service_role no inserta', $q$insert into public.aceptaciones_legales(user_id,correo,documento,version) values ('00000000-0000-0000-0000-0000000000a1','x','terminos','z')$q$);
select qa.niega('service_role no cambia', $q$update public.aceptaciones_legales set version = 'z'$q$);
select qa.niega('service_role no borra', 'delete from public.aceptaciones_legales');
reset role;

-- Cambio de versión: tener solo la anterior, o solo un documento, no basta.
insert into aceptaciones_legales(user_id, correo, documento, version) values
  (:'b', 'b@qa.test', 'terminos', '2000-01-01'), (:'b', 'b@qa.test', 'tratamiento-datos', '2000-01-01'), (:'b', 'b@qa.test', 'terminos', :'v');
set role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', :'b', 'role', 'authenticated')::text, false) \g /dev/null
select qa.ok('versión previa y medio aceptada: se vuelve a pedir', mi_aceptacion_legal()->>'aceptada' = 'false');
select qa.ok('completa lo que falta', aceptar_textos_legales(:'v')->>'aceptada' = 'true');
reset role;

-- Borrar la cuenta deja la prueba con fecha límite.
set role supabase_auth_admin;
delete from auth.users where id = :'a';
reset role;
select qa.ok('cuenta borrada', not exists (select 1 from auth.users where id = :'a'));
select qa.ok('la prueba queda, a 3 años', (select count(*) = 2 and bool_and(conservar_hasta = (now() at time zone 'America/Bogota')::date + interval '3 years') and bool_and(correo = 'a@qa.test')
  from aceptaciones_legales where user_id = :'a'));
select qa.ok('las demás cuentas no se tocan', (select bool_and(conservar_hasta is null) from aceptaciones_legales where user_id = :'b'));

-- ── Plazo al borrar: 10 años si pagó alguna vez, 3 si no, 10 si no se puede leer ──
insert into public.tier_limits(tier,display_name,ia_projects,total_projects,price_cop,sort_order) values ('free','Gratis',0,1,0,0),('pro_solo','Pro Solo',2,4,30000,1) on conflict do nothing;
-- `prep` recibe en %1$L el id y en %2$L el correo. El borrado va como lo hace Auth.
create function qa.plazo(caso text, anos int, prep text default null) returns text language plpgsql as $$
declare u uuid := gen_random_uuid(); c text := u||'@qa.test'; ok boolean;
begin
  insert into auth.users(id, email) values (u, c);
  insert into public.aceptaciones_legales(user_id, correo, documento, version) values (u, c, 'terminos', 'v'), (u, c, 'tratamiento-datos', 'v');
  if prep is not null then execute format(prep, u, c); end if;
  set local role supabase_auth_admin;
  delete from auth.users where id = u;
  reset role;
  select count(*) = 2 and bool_and(conservar_hasta = (now() at time zone 'America/Bogota')::date + make_interval(years => anos))
    into ok from public.aceptaciones_legales where user_id = u;
  return qa.ok('plazo '||anos||' años: '||caso, ok);
end $$;
\set fila 'insert into public.users_premium(user_id,tier,status,metadata) values (%1$L,''pro_solo'',''active'','
\set hecho 'insert into public.hub_suscripcion_hechos(user_id,evento_id,tipo,tier,evento_original) values (%1$L,''e1'','

select qa.plazo('nunca pagó', 3);
select qa.plazo('fila sin ningún pago', 3, $q$insert into public.users_premium(user_id,tier,status) values (%1$L,'pro_solo','cancelled')$q$);
select qa.plazo('regalo', 3, :'fila' || $q$'{"grant":"comp","source":"admin_set_user_plan"}')$q$);
select qa.plazo('pago abierto sin autorizar', 3, $q$insert into public.users_premium(user_id,tier,status,mp_preapproval_id,metadata) values (%1$L,'pro_solo','pending','pre1','{"mp_intentos":[{"id":"pre1","tier":"pro_solo"}],"mp_pendiente":{"id":"pre1","tier":"pro_solo"},"mp_devueltos":[],"last_payment_at":null}')$q$);
select qa.plazo('cobro rechazado sin origen', 3, :'fila' || $q$'{"mp_sin_origen":[{"id":"1","estado":"rejected"},{"id":"2","estado":"pending"}]}')$q$);
select qa.plazo('solo una baja en el Hub', 3, :'hecho' || $q$'cancelacion',null,null)$q$);
select qa.plazo('aviso aparcado que no es cobro', 3, $q$insert into public.hub_eventos_sin_resolver(evento_id,evento_tipo,cliente_email) values ('x'||%1$L,'suscripcion.cancelada',%2$L)$q$);
select qa.plazo('cobro de otro correo', 3, $q$insert into public.hub_outbox(mp_payment_id,payload) values ('o'||%1$L,'{"cliente_email":"otro@qa.test"}')$q$);

select qa.plazo('último pago de Mercado Pago', 10, $q$insert into public.users_premium(user_id,tier,status,last_payment_at) values (%1$L,'pro_solo','cancelled',now() - interval '5 years')$q$);
select qa.plazo('pago de Mercado Pago debajo de otro plan', 10, :'fila' || $q$'{"mp_debajo":{"metadata":{"mp_debajo":{"last_payment_at":"2025-01-01T00:00:00Z"}}}}')$q$);
select qa.plazo('mp_desde', 10, :'fila' || $q$'{"mp_desde":"2025-01-01T00:00:00Z"}')$q$);
select qa.plazo('cobro de Mercado Pago devuelto', 10, :'fila' || $q$'{"mp_devueltos":[{"id":"1","sub":"pre1"}]}')$q$);
select qa.plazo('cobro sin origen aprobado', 10, :'fila' || $q$'{"mp_sin_origen":[{"id":"1","estado":"approved"}]}')$q$);
select qa.plazo('contracargo sin origen', 10, :'fila' || $q$'{"mp_sin_origen":[{"id":"1","estado":"charged_back"}]}')$q$);
select qa.plazo('solo cobro del Hub', 10, :'hecho' || $q$'cobro','pro_solo',null)$q$);
select qa.plazo('solo devolución del Hub', 10, :'hecho' || $q$'reembolso',null,'e0')$q$);
select qa.plazo('pagó y después recibió un regalo', 10, :'fila' || $q$'{"grant":"comp"}'); insert into public.hub_suscripcion_hechos(user_id,evento_id,tipo,tier) values (%1$L,'e1','cobro','pro_solo')$q$);
-- Con la función real del regalo, sobre un pago de Mercado Pago.
select qa.plazo('pago de Mercado Pago y después admin_set_user_plan', 10, $q$insert into public.users_premium(user_id,tier,status,last_payment_at) values (%1$L,'pro_solo','active',now()); select public.admin_set_user_plan(%2$L,'pro_solo')$q$);
select qa.plazo('cobro por correo en hub_outbox', 10, $q$insert into public.hub_outbox(mp_payment_id,payload) values ('o'||%1$L, jsonb_build_object('cliente_email', upper(%2$L)))$q$);
select qa.plazo('cobro aparcado del Hub', 10, $q$insert into public.hub_eventos_sin_resolver(evento_id,evento_tipo,cliente_email) values ('y'||%1$L,'suscripcion.cobrada',upper(%2$L))$q$);
alter table public.hub_outbox rename to hub_outbox_oculta;
select qa.plazo('no se puede leer si pagó', 10);
alter table public.hub_outbox_oculta rename to hub_outbox;
select qa.ok('ninguna fila de cuenta borrada sin fecha', not exists (select 1 from aceptaciones_legales a where a.conservar_hasta is null and not exists (select 1 from auth.users u where u.id = a.user_id)));
