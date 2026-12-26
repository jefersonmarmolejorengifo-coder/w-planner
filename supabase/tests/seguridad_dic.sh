#!/usr/bin/env bash
# Pruebas de 20261222140000 (seguridad) y 20261222150000 (orden de avisos del Hub) sobre un Postgres desechable propio (Docker, sin red).
# Uso: bash supabase/tests/seguridad_dic.sh [dir_registros]
# Sale 0 si el contrato pasa y el diferencial solo trae los cambios esperados; 1 si no.
# Los casos de defectos (seg_30) se listan aparte y también hacen fallar; ESTRICTO=0 solo los lista.
set -uo pipefail
export MSYS_NO_PATHCONV=1
T="$(cd "$(dirname "$0")" && pwd)"; M="$T/../migrations"; NUEVAS=("$M/20261222140000_seguridad_dic.sql" "$M/20261222150000_hub_orden_eventos.sql")
OUT="${1:-$(mktemp -d)}"; mkdir -p "$OUT"
C="wpsegqa-$$-$RANDOM"
docker inspect "$C" >/dev/null 2>&1 && { echo "ya existe $C"; exit 2; }
docker run -d --name "$C" -m 700m --network none -e POSTGRES_PASSWORD=desechable public.ecr.aws/supabase/postgres:17.12.0.006 >/dev/null || exit 2
trap 'docker rm -f -v "$C" >/dev/null 2>&1' EXIT
for _ in $(seq 90); do
  docker logs "$C" 2>&1 | grep -q "PostgreSQL init process complete" && docker exec "$C" pg_isready -q -h 127.0.0.1 -U postgres && break; sleep 2
done
docker exec "$C" mkdir -p /tmp/qa
for f in "$T"/*.sql; do docker exec -i "$C" sh -c "cat > /tmp/qa/$(basename "$f")" < "$f"; done

sql() { docker exec -i "$C" psql -X -q -v ON_ERROR_STOP=1 -U "${U:-postgres}" -d "$1" "${@:2}"; }
die() { echo "ERROR: $1"; exit 1; }
base() { # crea la base $1 con dobles de auth y las migraciones previas
  # Copia de la base `postgres` de la imagen (esquema auth incluido), aún sin migrar.
  printf '%s\n' "alter database postgres allow_connections false;" \
    "select pg_terminate_backend(pid) from pg_stat_activity where datname='postgres';" "select pg_sleep(1);" \
    "create database $1 template postgres owner postgres;" "alter database postgres allow_connections true;" \
    | U=supabase_admin sql template1 >/dev/null || die "create $1"
  U=supabase_admin sql "$1" < "$T/seg_00_dobles.sql" || die dobles
  for f in "$M"/*.sql; do [ "$f" -ef "${NUEVAS[0]}" ] || [ "$f" -ef "${NUEVAS[1]}" ] && continue; sql "$1" < "$f" >>"$OUT/migraciones.log" 2>&1 || die "$f en $1"; done
}
nueva() { for i in 1 2; do for f in "${NUEVAS[@]}"; do sql "$1" < "$f" >>"$OUT/migraciones.log" 2>&1 || die "$(basename "$f"), pasada $i en $1"; echo "OK $(basename "$f") pasada $i ($1)"; done; done; }

: > "$OUT/migraciones.log"
# Las bases se clonan de `postgres` antes de tocarlo.
base vacia; nueva vacia
base datos; sql datos < "$T/seg_01_datos.sql" || die datos
sql datos < "$T/seg_05_hub_previo.sql" || die "datos del Hub"
sql datos < "$T/seg_10_app.sql" 2>"$OUT/app-antes.err" | grep '^RES|' > "$OUT/app-antes.txt"
nueva datos
# Las dos pasadas (y la siembra) no tocan ni un dato de users_premium.
previo() { docker exec "$C" psql -X -q -At -U postgres -d datos -c "$1"; }
cambiadas=$(previo "select count(*) from (select user_id,tier,status,current_period_end,last_payment_at,metadata,updated_at from users_premium except select * from qa.previo) x")
filas=$(previo "select (select count(*) from users_premium)=(select count(*) from qa.previo)")
sembrados=$(previo "select string_agg(right(user_id::text,2)||':'||tipo||':'||evento_id, ' ' order by user_id, tipo) from hub_suscripcion_hechos")
esperados="f1:cobro:e1 f3:cobro:e3 f3:reembolso:x3 f5:cobro:local:00000000-0000-0000-0000-0000000000f5"
sql datos < "$T/seg_10_app.sql" 2>"$OUT/app-despues.err" | grep '^RES|' > "$OUT/app-despues.txt"
[ -s "$OUT/app-antes.txt" ] && [ -s "$OUT/app-despues.txt" ] || die "la batería de la app no produjo salida"

fallo=0
[ "$cambiadas" = 0 ] && [ "$filas" = t ] && echo "PASA datos existentes: users_premium intacta" || { echo "FALLA datos existentes: $cambiadas filas cambiadas"; fallo=1; }
[ "$sembrados" = "$esperados" ] && echo "PASA siembra del Hub" || { echo "FALLA siembra del Hub: $sembrados"; fallo=1; }
echo "== diferencial de la app publicada (antes < > después) =="
diff "$OUT/app-antes.txt" "$OUT/app-despues.txt" | grep '^[<>]' | tee "$OUT/app-diff.txt"
# Único cambio admitido: anon pierde check_rate_limit.
inesperado=$(grep -v '|anon rpc check_rate_limit|' "$OUT/app-diff.txt")
[ -z "$inesperado" ] || { echo "FALLA: cambios no esperados en la app"; fallo=1; }

echo "== contrato =="
sql datos < "$T/seg_20_contrato.sql" 2>"$OUT/contrato.err" | grep '^RES|' > "$OUT/contrato.txt" || die "seg_20: $(cat "$OUT/contrato.err")"
echo "$(grep -c '|PASA$' "$OUT/contrato.txt") pasan, $(grep -c '|FALLA' "$OUT/contrato.txt") fallan"
grep '|FALLA' "$OUT/contrato.txt" && fallo=1

echo "== concurrencia: reservas de evolución =="
reservar="set role service_role; set request.jwt.claims='{\"role\":\"service_role\"}';"
q() { docker exec "$C" psql -X -q -At -U postgres -d datos -c "$1"; }
q "delete from user_evolutions; delete from evolution_reservations"
printf '%s begin; select can_generate from reservar_evolucion(9001); select pg_sleep(4); commit;\n' "$reservar" | sql datos -At > "$OUT/conc-a.txt" &
sleep 1.5
printf '%s select can_generate from reservar_evolucion(9001);\n' "$reservar" | sql datos -At > "$OUT/conc-b.txt"
wait
r="$(grep -E '^[tf]$' "$OUT/conc-a.txt")$(grep -E '^[tf]$' "$OUT/conc-b.txt")"
[ "$r" = tf ] && echo "PASA dos solapadas: $r" || { echo "FALLA dos solapadas: $r"; fallo=1; }
for ronda in 1 2 3; do
  q "delete from evolution_reservations"
  rm -f "$OUT"/conc-n-*.txt
  for i in $(seq 10); do printf '%s select can_generate from reservar_evolucion(9001);\n' "$reservar" | sql datos -At > "$OUT/conc-n-$i.txt" & done; wait
  cat "$OUT"/conc-n-*.txt > "$OUT/conc-n.txt"
  n=$(grep -c '^t$' "$OUT/conc-n.txt"); total=$(grep -cE '^[tf]$' "$OUT/conc-n.txt")
  [ "$n" = 1 ] && [ "$total" = 10 ] && echo "PASA ronda $ronda: 1 de 10" || { echo "FALLA ronda $ronda: $n de $total"; fallo=1; }
done

for par in "orden de avisos del Hub:seg_40_hub:hub" "cupos y topes por dueño:seg_50_cupos:cupos" "seguridad C (B-4, B-8 a B-11):seg_60_c:segc" "seguridad E (D-6):seg_70_e:sege"; do
  IFS=: read -r titulo arch reg <<< "$par"
  echo "== $titulo =="
  sql datos < "$T/$arch.sql" 2>"$OUT/$reg.err" | grep '^RES|' > "$OUT/$reg.txt" || die "$arch: $(cat "$OUT/$reg.err")"
  echo "$(grep -c '|PASA$' "$OUT/$reg.txt") pasan, $(grep -c '|FALLA' "$OUT/$reg.txt") fallan"
  grep '|FALLA' "$OUT/$reg.txt" && fallo=1
done

echo "== carreras de cupo y de avisos (conexiones distintas) =="
# Un solo docker exec: las conexiones paralelas nacen dentro del contenedor.
docker exec -i "$C" sh > "$OUT/carreras.txt" 2>"$OUT/carreras.err" <<'SH'
q() { psql -X -q -At -U postgres -d datos -c "$1"; }
como() { printf "set role authenticated; set request.jwt.claims='{\"sub\":\"00000000-0000-0000-0000-00000000000%s\",\"role\":\"authenticated\",\"email\":\"owner@qa.test\"}';" "$1"; }
u="'00000000-0000-0000-0000-00000000000a'"
q "insert into users_premium(user_id,tier,status) values($u,'pro_solo','active') on conflict(user_id) do update set tier='pro_solo',status='active',current_period_end=null,metadata='{}'"
q "update projects set ia_enabled=false where owner_id=$u; delete from projects where id in (9100,9101,9102); insert into projects(id,name,description,config,owner_id) values(9100,'c','d','{}',$u)"
# cupo de IA 2 y tres tableros pedidos a la vez
for p in 9001 9002 9100; do printf '%s begin; select set_project_ia_enabled(%s,true); select pg_sleep(2); commit;' "$(como a)" $p | psql -X -q -At -U postgres -d datos >/dev/null 2>>/tmp/qa/err.txt & done; wait
echo "ia=$(q "select count(*) from projects where owner_id=$u and ia_enabled")"
# cupo de tableros (pro_solo: 4; hay 3) y dos altas a la vez
for n in x y; do printf "%s begin; select create_project_secure('%s','d','{}'); select pg_sleep(2); commit;" "$(como a)" $n | psql -X -q -At -U postgres -d datos >/dev/null 2>>/tmp/qa/err.txt & done; wait
echo "tableros=$(q "select count(*) from projects where owner_id=$u")"
# cuota de chat (100): 99 usados y 8 a la vez
q "update users_premium set tier='pro_power' where user_id=$u; delete from chat_uso_duenio; insert into chat_uso_duenio values($u,date_trunc('month',now())::date,99,now())"
for i in 1 2 3 4 5 6 7 8; do q "select project_chat_consume_quota(9001)->>'allowed'" > /tmp/qa/chat$i & done; wait
echo "chat=$(cat /tmp/qa/chat? | grep -c true)"
# evolutivo: un dueño con cupo 2 y tres tableros pidiendo a la vez
q "update users_premium set tier='pro_solo' where user_id=$u; delete from evolution_reservations; delete from uso_ia; delete from user_evolutions; update projects set ia_enabled=true, ia_enabled_at=null where id in (9001,9002,9100)"
for p in 9001 9002 9100; do q "begin; select can_generate from reservar_evolucion($p); select pg_sleep(2); commit;" > /tmp/qa/evo$p & done; wait
echo "evolucion=$(cat /tmp/qa/evo9??? | grep -c '^t$')"
# informes: el mismo tablero pedido dos veces a la vez
q "delete from uso_ia"
for i in 1 2; do q "begin; select reservar_informe(9001,'weekly_po'); select pg_sleep(2); commit;" > /tmp/qa/inf$i & done; wait
echo "informe=$(cat /tmp/qa/inf? | grep -c '"permitido": true')"
# avisos del Hub del mismo usuario cruzados: cobro y pausa en los dos órdenes
h="'00000000-0000-0000-0000-00000000000e'"
cobro() { echo "insert into users_premium(user_id,tier,status,current_period_end,last_payment_at,metadata) values($h,'pro_solo','active','$3','$2','{\"provider\":\"wompi-hub\",\"hub_evento_id\":\"$1\",\"hub_suscripcion_id\":\"s1\",\"hub_periodo\":\"2027-12-01\",\"hub_fecha\":\"$2\",\"last_event\":\"suscripcion.cobrada\"}') on conflict(user_id) do update set tier=excluded.tier,status=excluded.status,current_period_end=excluded.current_period_end,last_payment_at=excluded.last_payment_at,metadata=excluded.metadata"; }
pausa="insert into hub_suscripcion_hechos(user_id,evento_id,tipo,suscripcion_id,fecha) values($h,'p1','pausa','s1','2027-12-05T00:00:00Z')"
ver() { q "select tier||'/'||status from users_premium where user_id=$h"; }
reset() { q "delete from users_premium where user_id=$h; delete from hub_suscripcion_hechos where user_id=$h"; }
for previa in si no; do
 for primero in cobro pausa; do
  reset
  if [ $previa = si ]; then q "set role service_role; $(cobro c0 2027-12-01T12:00:00Z 2028-01-01T00:00:00Z)"; fi
  a="set role service_role; $(cobro c1 2027-12-01T15:00:00Z 2028-01-02T00:00:00Z)"; b="set role service_role; $pausa"
  [ $primero = pausa ] && { t="$a"; a="$b"; b="$t"; }
  q "begin; $a; select pg_sleep(2); commit;" >/dev/null & sleep 0.5; q "$b" >/dev/null & wait
  echo "hub-$previa-$primero=$(ver)"
 done
done
reset
cat /tmp/qa/err.txt >&2
SH
cat "$OUT/carreras.txt"
esperado="ia=2 tableros=4 chat=1 evolucion=2 informe=1 hub-si-cobro=pro_solo/cancelled hub-si-pausa=pro_solo/cancelled hub-no-cobro=pro_solo/cancelled hub-no-pausa=pro_solo/cancelled"
[ "$(tr -d '\r' < "$OUT/carreras.txt" | tr '\n' ' ' | sed 's/ $//')" = "$esperado" ] && echo "PASA carreras" || { echo "FALLA carreras (esperado: $esperado)"; fallo=1; }

echo "== casos de defectos D1-D3 y D0 =="
sql datos < "$T/seg_30_defectos.sql" 2>"$OUT/defectos.err" | grep '^RES|' | tee "$OUT/defectos.txt"
[ -s "$OUT/defectos.txt" ] || die "seg_30 sin salida"
[ "${ESTRICTO:-1}" = 1 ] && grep -q '|FALLA' "$OUT/defectos.txt" && fallo=1
echo "== repetir las migraciones sobre datos ya usados =="
foto() { docker exec "$C" psql -X -q -At -U postgres -d datos -c "select md5(coalesce(string_agg(u::text, '|' order by user_id), '')) from users_premium u"; }
antes=$(foto); nueva datos >/dev/null
[ "$antes" = "$(foto)" ] && echo "PASA tercera y cuarta pasada: users_premium intacta" || { echo "FALLA: la repetición cambió users_premium"; fallo=1; }

echo "== paso de despliegue 01 (revocar check_rate_limit) =="
D="$T/../../.factory/despliegue/01-revocar-check-rate-limit.sql"
if [ -f "$D" ]; then
  sql datos < "$D" >>"$OUT/migraciones.log" 2>&1 && sql datos < "$D" >>"$OUT/migraciones.log" 2>&1 || die "despliegue 01"
  priv() { docker exec "$C" psql -X -q -At -U postgres -d datos -c "select concat_ws('', has_function_privilege('anon',f,'execute'), has_function_privilege('authenticated',f,'execute'), has_function_privilege('service_role',f,'execute')) from (select 'public.check_rate_limit(text,integer,integer)' f) x"; }
  [ "$(priv)" = fft ] && echo "PASA despliegue 01, dos veces: solo service_role" || { echo "FALLA despliegue 01: $(priv)"; fallo=1; }
else echo "sin archivo de despliegue: no se comprueba"; fi

echo "registros: $OUT"
exit $fallo
