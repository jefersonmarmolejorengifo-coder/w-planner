#!/usr/bin/env bash
# Seguridad D: avisos del Hub y de Mercado Pago en todos los órdenes, con los manejadores reales sobre el SQL real
# (Postgres y PostgREST desechables propios). Uso: bash supabase/tests/union_dic.sh [dir_registros]. Sale 1 si algo falla.
set -uo pipefail
export MSYS_NO_PATHCONV=1
T="$(cd "$(dirname "$0")" && pwd)"; R="$T/../.."; M="$R/supabase/migrations"; AQUI="${1:-$(mktemp -d)}"; mkdir -p "$AQUI"
ID="wpsegd-u-$$-$RANDOM"; PG="$ID-pg"; REST="$ID-rest"; NET="$ID-net"
docker inspect "$PG" >/dev/null 2>&1 && exit 2
docker network create "$NET" >/dev/null || exit 2
trap 'docker rm -f -v "$REST" "$PG" >/dev/null 2>&1; docker network rm "$NET" >/dev/null 2>&1' EXIT
docker run -d --name "$PG" --network "$NET" -m 700m -e POSTGRES_PASSWORD=desechable public.ecr.aws/supabase/postgres:17.12.0.006 >/dev/null || exit 2
for _ in $(seq 90); do
  docker logs "$PG" 2>&1 | grep -q "PostgreSQL init process complete" && docker exec "$PG" pg_isready -q -h 127.0.0.1 -U postgres && break; sleep 2
done
sql() { docker exec -i "$PG" psql -X -q -v ON_ERROR_STOP=1 -U "${U:-postgres}" -d postgres "$@"; }
U=supabase_admin sql < "$T/seg_00_dobles.sql" || exit 1
for f in "$M"/*.sql; do sql < "$f" >>"$AQUI/migraciones.log" 2>&1 || { echo "falla $f"; exit 1; }; done
sql < "$T/seg_01_datos.sql" >>"$AQUI/migraciones.log" 2>&1 || exit 1
sql >>"$AQUI/migraciones.log" 2>&1 <<'SQL' || exit 1
-- seg_01_datos no trae Pro Team: valores de _historico/016.
insert into public.tier_limits(tier,display_name,ia_projects,total_projects,price_cop,sort_order,features,chat_msg_quota)
values('pro_team','Pro Team',5,9,55000,2,'{}',0) on conflict (tier) do nothing;
-- Solo para estas corridas. El reloj no se puede mover: se envejecen los datos.
insert into public.projects(id,name,description,config,owner_id) values(9900,'u','d','{}','00000000-0000-0000-0000-00000000000e');
create function public.qa_vaciar() returns void language sql security definer as $$
  delete from public.users_premium where user_id='00000000-0000-0000-0000-00000000000e';
  delete from public.hub_suscripcion_hechos where user_id='00000000-0000-0000-0000-00000000000e';
  delete from public.hub_eventos_sin_resolver where true;
  delete from public.api_rate_limits where true;
$$;
create function public.qa_mover(j text, d int) returns text language plpgsql as $$
declare m text; r text := j; begin
  for m in select distinct x[1] from regexp_matches(j, '"(\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d))"', 'g') x loop
    r := replace(r, '"'||m||'"', to_json(m::timestamptz - make_interval(days => d))::text);
  end loop; return r; end $$;
create function public.qa_envejecer(d int) returns void language plpgsql security definer as $$
begin
  perform set_config('app.hub_proyeccion','on',true);
  update public.users_premium set current_period_end = current_period_end - make_interval(days=>d),
    last_payment_at = last_payment_at - make_interval(days=>d), metadata = public.qa_mover(metadata::text, d)::jsonb
    where user_id='00000000-0000-0000-0000-00000000000e';
  update public.hub_suscripcion_hechos set fecha = fecha - make_interval(days=>d), creado_en = creado_en - make_interval(days=>d),
    periodo_inicio = periodo_inicio - make_interval(days=>d), periodo_fin = periodo_fin - make_interval(days=>d)
    where user_id='00000000-0000-0000-0000-00000000000e';
  perform set_config('app.hub_proyeccion','off',true);
end $$;
-- Lo que da la base hoy: el plan efectivo (plan_actual, lo usa el cron) y lo que ve la app.
create function public.qa_plan() returns json language sql security definer as $$
  select json_build_object(
    'tier', coalesce((select case when public.plan_vigente(a.tier,a.status,a.current_period_end,a.last_payment_at,a.metadata) then a.tier else 'free' end
                        from public.plan_actual('00000000-0000-0000-0000-00000000000e') a), 'free'),
    'app', (select case when c.status='active' then c.tier else 'free' end from public.user_ia_capacity('00000000-0000-0000-0000-00000000000e') c),
    'cupo', public.cupo_ia('00000000-0000-0000-0000-00000000000e'),
    'cupo_tier', (select jsonb_object_agg(t.tier, t.ia_projects) from public.tier_limits t))
$$;
revoke all on function public.qa_vaciar(), public.qa_envejecer(int), public.qa_plan() from public, anon, authenticated;
grant execute on function public.qa_vaciar(), public.qa_envejecer(int), public.qa_plan() to service_role;
SQL
echo "alter role authenticator with login password 'desechable';" | U=supabase_admin sql >/dev/null || exit 1
docker run -d --name "$REST" --network "$NET" -m 200m -p 127.0.0.1::3000 \
  -e PGRST_DB_URI="postgres://authenticator:desechable@$PG:5432/postgres" -e PGRST_DB_SCHEMAS=public -e PGRST_DB_ANON_ROLE=anon \
  -e PGRST_JWT_SECRET=secreto-doble-de-prueba-de-32-caracteres-o-mas public.ecr.aws/supabase/postgrest:v16.4 >/dev/null || exit 1
PUERTO=$(docker port "$REST" 3000/tcp | head -1 | sed 's/.*://')
for _ in $(seq 30); do curl -s -o /dev/null "http://127.0.0.1:$PUERTO/" && break; sleep 1; done
sleep 2
cd "$R" && node supabase/tests/union_dic.mjs "$PUERTO"
