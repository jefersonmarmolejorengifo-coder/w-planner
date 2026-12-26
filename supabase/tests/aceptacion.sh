#!/usr/bin/env bash
# Pruebas de 20261226120000 (aceptación legal) sobre un Postgres desechable propio (Docker, sin red).
# Uso: bash supabase/tests/aceptacion.sh [dir_registros]. Sale 1 si algo falla.
set -uo pipefail
export MSYS_NO_PATHCONV=1
T="$(cd "$(dirname "$0")" && pwd)"; M="$T/../migrations"; NUEVA="$M/20261226120000_aceptacion_legal.sql"
OUT="${1:-$(mktemp -d)}"; mkdir -p "$OUT"
C="wpacep-$$-$RANDOM"
docker inspect "$C" >/dev/null 2>&1 && { echo "ya existe $C"; exit 2; }
docker run -d --name "$C" -m 700m --network none -e POSTGRES_PASSWORD=desechable public.ecr.aws/supabase/postgres:17.12.0.006 >/dev/null || exit 2
trap 'docker rm -f -v "$C" >/dev/null 2>&1' EXIT
for _ in $(seq 90); do
  docker logs "$C" 2>&1 | grep -q "PostgreSQL init process complete" && docker exec "$C" pg_isready -q -h 127.0.0.1 -U postgres && break; sleep 2
done
sql() { docker exec -i "$C" psql -X -q -v ON_ERROR_STOP=1 -U "${U:-postgres}" -d postgres "$@"; }
U=supabase_admin sql < "$T/seg_00_dobles.sql" || exit 1
for f in "$M"/*.sql; do sql < "$f" >>"$OUT/migraciones.log" 2>&1 || { echo "falla $f"; exit 1; }; done
sql < "$NUEVA" >>"$OUT/migraciones.log" 2>&1 || { echo "falla la segunda pasada"; exit 1; }
echo "OK migración aplicada dos veces"
U=supabase_admin sql < "$T/aceptacion.sql" 2>"$OUT/aceptacion.err" | grep '^RES|' > "$OUT/aceptacion.txt" || { cat "$OUT/aceptacion.err"; exit 1; }
[ -s "$OUT/aceptacion.err" ] && cat "$OUT/aceptacion.err"
fallo=0
# Dos pestañas a la vez: la segunda espera a la primera y no falla ni duplica.
q() { docker exec -i "$C" psql -X -q -At -v ON_ERROR_STOP=1 -U postgres -d postgres "$@"; }
u=00000000-0000-0000-0000-0000000000c3
q -c "insert into auth.users(id,email) values ('$u','c@qa.test')" || exit 1
aceptar="set role authenticated; select set_config('request.jwt.claims','{\"sub\":\"$u\",\"role\":\"authenticated\"}',false); select aceptar_textos_legales((mi_aceptacion_legal())->>'version')->>'aceptada';"
printf 'begin; %s select pg_sleep(3); commit;\n' "$aceptar" | q > "$OUT/a.txt" 2>&1 & sleep 1
printf '%s\n' "$aceptar" | q > "$OUT/b.txt" 2>&1; rb=$?; wait
[ $rb = 0 ] && grep -q '^true' "$OUT/a.txt" && grep -q '^true' "$OUT/b.txt" && [ "$(q -c "select count(*) from aceptaciones_legales where user_id='$u'")" = 2 ] \
  && echo "RES|dos pestañas a la vez: 2 filas|PASA" >>"$OUT/aceptacion.txt" || echo "RES|dos pestañas a la vez|FALLA" >>"$OUT/aceptacion.txt"
# Aceptar y borrar a la vez, en los dos órdenes: nunca queda una fila sin fecha.
sinfecha() { q -c "select count(*) from aceptaciones_legales a where a.conservar_hasta is null and not exists (select 1 from auth.users u where u.id=a.user_id)"; }
borrar() { printf "begin; delete from auth.users where id='%s'; %s commit;\n" "$1" "$2" | U=supabase_admin sql -At; }
como() { echo "set role authenticated; select set_config('request.jwt.claims','{\"sub\":\"$1\",\"role\":\"authenticated\"}',false); select aceptar_textos_legales((mi_aceptacion_legal())->>'version')->>'aceptada';"; }
res() { if eval "$2"; then echo "RES|$1|PASA"; else echo "RES|$1|FALLA"; fi >>"$OUT/aceptacion.txt"; }
d=00000000-0000-0000-0000-0000000000d4; e=00000000-0000-0000-0000-0000000000e5
q -c "insert into auth.users(id,email) values ('$d','d@qa.test'),('$e','e@qa.test')" || exit 1
printf 'begin; %s select pg_sleep(3); commit;\n' "$(como $d)" | q > "$OUT/d1.txt" 2>&1 & sleep 1
borrar $d "" > "$OUT/d2.txt" 2>&1; rb=$?; wait
res "aceptar y, a la vez, borrar: 2 filas con fecha" '[ $rb = 0 ] && [ "$(q -c "select count(*) from aceptaciones_legales where user_id='"'$d'"' and conservar_hasta is not null")" = 2 ] && [ "$(sinfecha)" = 0 ]'
borrar $e "select pg_sleep(3);" > "$OUT/e1.txt" 2>&1 & pb=$!; sleep 1
printf '%s\n' "$(como $e)" | q > "$OUT/e2.txt" 2>&1; re2=$?; wait $pb; re1=$?
res "borrar y, a la vez, aceptar: no escribe nada" '[ $re1 = 0 ] && [ $re2 = 0 ] && grep -q "^false" "$OUT/e2.txt" && [ "$(q -c "select count(*) from aceptaciones_legales where user_id='"'$e'"'")" = 0 ] && [ "$(sinfecha)" = 0 ]'
# F-1: repetir A quita el permiso; repetir esta después lo devuelve.
permiso() { q -c "select has_function_privilege('authenticated','public.mi_aceptacion_legal()','execute') and has_function_privilege('authenticated','public.aceptar_textos_legales(text)','execute')"; }
sql < "$M/20261222140000_seguridad_dic.sql" >>"$OUT/migraciones.log" 2>&1 || { echo "falla repetir A"; exit 1; }
res "repetir A quita el permiso (por eso se repite la de aceptación)" '[ "$(permiso)" = f ]'
sql < "$NUEVA" >>"$OUT/migraciones.log" 2>&1
res "repetir la de aceptación lo devuelve" '[ "$(permiso)" = t ]'
echo "$(grep -c '|PASA$' "$OUT/aceptacion.txt") pasan, $(grep -c '|FALLA' "$OUT/aceptacion.txt") fallan"
grep '|FALLA' "$OUT/aceptacion.txt" && fallo=1
echo "registros: $OUT"
exit $fallo
