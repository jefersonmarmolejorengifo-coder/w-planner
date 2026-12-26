-- ─────────────────────────────────────────────────────────────────────────────
-- SEGURIDAD DICIEMBRE (A) — permisos y vigencia de planes en la base.
-- Hallazgos S3 (base), S4 (lectura), S6, S8 (reserva), B1 y B2 de la auditoría
-- del 2026-12-21.
--
-- ORDEN: se aplica ANTES que la API nueva. La app publicada sigue funcionando:
-- no cambia ninguna firma ni columna de las RPC existentes.
--
-- NO revoca check_rate_limit a `authenticated`: la API publicada la llama con el
-- token del usuario y deja pasar ante el error, así que apagaría sus límites. Se
-- revoca después de publicar la API: .factory/despliegue/01-revocar-check-rate-limit.sql
-- (y otra vez si se repite esta migración, que lo vuelve a conceder).
--
-- IDEMPOTENTE: se puede correr varias veces.
--
-- REVERSIÓN, en este orden:
--   1. volver a crear las cinco funciones de plan y can_generate_evolution desde
--      20260806230000 (enforce_project_limit y project_chat_quota_for, desde el
--      baseline);
--   2. volver a crear set_project_ia_enabled y las tres project_chat_*_quota*
--      desde el baseline; borrar los triggers *_guarda_* y las funciones nuevas
--      (guarda_*, plan_actual, plan_vigente, plan_fin, plan_rango, mp_vigente_debajo, fin_dia_colombia, *_evolucion,
--      evolucion_disponible, cupo_ia, proyecto_con_ia, reservar_informe), las
--      tablas evolution_reservations, uso_ia y chat_uso_duenio, y la columna
--      projects.ia_enabled_at;
--   3. a authenticated: GRANT INSERT, UPDATE ON projects y GRANT DELETE, TRUNCATE
--      ON report_configs, email_config;
--   4. ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT EXECUTE ON FUNCTIONS TO
--      PUBLIC, y IN SCHEMA public TO authenticated.
--   Los EXECUTE retirados a anon y authenticated no los usa la app: no hace falta
--   devolverlos.
-- ─────────────────────────────────────────────────────────────────────────────

BEGIN;
SET LOCAL lock_timeout = '5s';

-- ── 1. Vigencia del plan (S4) ────────────────────────────────────────────────

-- Primer instante en que un día pagado deja de valer: la medianoche de Colombia
-- que cierra ese día. El Hub guardó fechas sin hora, que quedaron a las 00:00
-- UTC (las 7 p. m. del día ANTERIOR en Colombia): esas se leen por su día UTC.
-- Cualquier otro instante se lee por su día en Colombia.
-- Sin SET search_path a propósito: solo usa lo propio de Postgres y así se incrusta en
-- cada consulta en vez de ejecutarse aparte.
CREATE OR REPLACE FUNCTION public.fin_dia_colombia(p_instante timestamptz)
 RETURNS timestamptz
 LANGUAGE sql
 STABLE
AS $function$
  SELECT ((CASE
      WHEN (p_instante AT TIME ZONE 'UTC')::time = TIME '00:00'
        THEN (p_instante AT TIME ZONE 'UTC')::date
      ELSE (p_instante AT TIME ZONE 'America/Bogota')::date
    END + 1)::timestamp) AT TIME ZONE 'America/Bogota';
$function$;

-- Hasta cuándo está pagado un plan. El webhook de Mercado Pago publicado renueva
-- last_payment_at en cada cobro pero no current_period_end, que queda vieja: vale la
-- mayor entre esa fecha y un mes desde el último cobro, o se cortaría a quien sigue
-- pagando. El Hub sí manda la fecha en cada cobro.
CREATE OR REPLACE FUNCTION public.plan_fin(p_fin timestamptz, p_ultimo_pago timestamptz, p_metadata jsonb)
 RETURNS timestamptz
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public'
AS $function$
BEGIN
  IF p_fin IS NOT NULL AND (p_ultimo_pago IS NULL OR COALESCE(p_metadata ->> 'provider', '') = 'wompi-hub') THEN
    RETURN public.fin_dia_colombia(p_fin);
  END IF;
  RETURN GREATEST(public.fin_dia_colombia(p_fin), public.fin_dia_colombia(p_ultimo_pago + INTERVAL '1 month'));
END;
$function$;

-- ¿El plan da acceso? Única definición de vigencia; la usan todas las demás.
--   active    → sin fecha: siempre. Con fecha: hasta el fin del día + 7 días.
--               El plan gratis y las cortesías (grant=comp) no vencen.
--   cancelled → baja o pausa voluntaria: conserva un plan de pago hasta el fin
--               del último día pagado, sin gracia. Un reembolso deja tier=free.
--   resto     → sin acceso.
-- En plpgsql y no en sql: el cron la llama miles de veces y así no se planifica en cada una.
CREATE OR REPLACE FUNCTION public.plan_vigente(
  p_tier text, p_status text, p_fin timestamptz, p_ultimo_pago timestamptz,
  p_metadata jsonb, p_ahora timestamptz DEFAULT now())
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public'
AS $function$
DECLARE
  v_tier   text := COALESCE(p_tier, 'free');
  v_status text := COALESCE(p_status, 'active');
  v_fin    timestamptz;
BEGIN
  IF v_status = 'active' THEN
    IF v_tier = 'free' OR COALESCE(p_metadata ->> 'grant', '') = 'comp' OR p_fin IS NULL THEN RETURN true; END IF;
  ELSIF v_status <> 'cancelled' OR v_tier = 'free' THEN
    RETURN false;
  END IF;
  v_fin := public.plan_fin(p_fin, p_ultimo_pago, p_metadata);
  RETURN COALESCE(v_fin + CASE v_status WHEN 'active' THEN INTERVAL '7 days' ELSE INTERVAL '0' END > p_ahora, false);
END;
$function$;

-- El primer plan de Mercado Pago que da acceso entre los guardados uno debajo de otro
-- en metadata.mp_debajo. Nulo si no hay ninguno.
CREATE OR REPLACE FUNCTION public.mp_vigente_debajo(p_metadata jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public'
AS $function$
DECLARE
  d jsonb := p_metadata -> 'mp_debajo';
BEGIN
  WHILE jsonb_typeof(d) = 'object' LOOP
    IF d ->> 'tier' <> 'free' AND public.plan_vigente(d ->> 'tier', d ->> 'status',
         (d ->> 'current_period_end')::timestamptz, (d ->> 'last_payment_at')::timestamptz, d -> 'metadata') THEN
      RETURN d;
    END IF;
    d := d -> 'metadata' -> 'mp_debajo';
  END LOOP;
  RETURN NULL;
END;
$function$;

-- Para comparar dos planes que dan acceso: primero el mayor y, a igual plan, el que
-- vence más tarde (plan_fin; sin fecha, nunca).
CREATE OR REPLACE FUNCTION public.plan_rango(
  p_tier text, p_status text, p_fin timestamptz, p_ultimo_pago timestamptz, p_metadata jsonb)
 RETURNS numeric[]
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public'
AS $function$
BEGIN
  RETURN ARRAY[
    COALESCE((SELECT t.sort_order FROM public.tier_limits t WHERE t.tier = p_tier), 0)::numeric,
    CASE WHEN p_fin IS NULL AND p_status = 'active' THEN 'Infinity'
         ELSE COALESCE(extract(epoch FROM public.plan_fin(p_fin, p_ultimo_pago, p_metadata)), 'Infinity') END];
END;
$function$;

-- El plan que le toca HOY a un usuario; todas las lecturas pasan por aquí. Quien tiene
-- a la vez un plan pagado y vigente por Mercado Pago y otro por el Hub recibe el mayor;
-- cuando uno vence o se devuelve, queda el otro. Se decide al leer, con lo que hay
-- pagado por cada vía, y por eso no importa cuál ocupa la fila ni qué aviso llegó antes.
--   Mercado Pago: la fila, si es suya y da acceso; si no, lo guardado en mp_debajo.
--   Hub: la fila, si es suya y da acceso; si no, lo que sostienen sus avisos.
-- Una cortesía o un plan puesto a mano no compiten: mandan mientras den acceso.
-- Sin nada vigente, la fila tal cual; sin fila, ninguna.
-- Los avisos del Hub llegan con 20261222150000: hasta entonces no se consultan.
CREATE OR REPLACE FUNCTION public.plan_actual(p_user_id uuid)
 RETURNS TABLE(tier text, status text, current_period_end timestamptz, last_payment_at timestamptz, metadata jsonb)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  u         public.users_premium;
  h         record;
  d         jsonb;
  v_vigente boolean;
  v_es_hub  boolean;
  v_hay_hub boolean := false;
  -- Rango de lo que da acceso: la fila y lo guardado de cada vía. {-1}: nada.
  r_fila    numeric[] := '{-1}';
  r_mp      numeric[] := '{-1}';
  r_hub     numeric[] := '{-1}';
BEGIN
  SELECT * INTO u FROM public.users_premium x WHERE x.user_id = p_user_id;
  IF NOT FOUND THEN RETURN; END IF;

  v_vigente := public.plan_vigente(u.tier, u.status, u.current_period_end, u.last_payment_at, u.metadata);
  v_es_hub  := u.metadata ->> 'provider' IS NOT DISTINCT FROM 'wompi-hub';

  IF NOT v_vigente OR (u.tier <> 'free' AND COALESCE(u.metadata ->> 'grant', '') <> 'comp'
                       AND (v_es_hub OR u.mp_preapproval_id IS NOT NULL)) THEN
    IF v_es_hub OR NOT v_vigente THEN
      d := public.mp_vigente_debajo(u.metadata);
      IF d IS NOT NULL THEN
        r_mp := public.plan_rango(d ->> 'tier', d ->> 'status', (d ->> 'current_period_end')::timestamptz,
                                  (d ->> 'last_payment_at')::timestamptz, d -> 'metadata');
      END IF;
    END IF;

    -- Calcular el plan del Hub cuesta: solo si algún cobro puede dar acceso todavía
    -- (su fin, el cierre de ese día y los 7 días de gracia caben en 10 días).
    IF NOT (v_es_hub AND v_vigente) AND to_regclass('public.hub_suscripcion_hechos') IS NOT NULL THEN
      IF EXISTS (SELECT 1 FROM public.hub_suscripcion_hechos c
                 WHERE c.user_id = p_user_id AND c.tipo = 'cobro'
                   AND COALESCE(c.periodo_fin, COALESCE(c.fecha, c.periodo_inicio, c.creado_en) + INTERVAL '1 month')
                       + INTERVAL '10 days' > now()) THEN
        SELECT x.* INTO h FROM public.hub_plan_proyectado(p_user_id) x
        WHERE x.tier <> 'free' AND public.plan_vigente(x.tier, x.status, x.fin, x.ultimo_pago, x.meta)
          -- Si la fila es de ese mismo cobro, manda la fila: pudo ajustarse a mano.
          AND NOT (v_es_hub AND COALESCE(u.metadata ->> 'hub_evento_id', 'local:' || p_user_id) = x.meta ->> 'hub_evento_id');
        v_hay_hub := FOUND;
        IF v_hay_hub THEN r_hub := public.plan_rango(h.tier, h.status, h.fin, h.ultimo_pago, h.meta); END IF;
      END IF;
    END IF;

    IF v_vigente AND (d IS NOT NULL OR v_hay_hub) THEN
      r_fila := public.plan_rango(u.tier, u.status, u.current_period_end, u.last_payment_at, u.metadata);
    END IF;

    IF r_hub > r_mp AND r_hub > r_fila THEN
      RETURN QUERY SELECT h.tier, h.status, h.fin, h.ultimo_pago, h.meta;
      RETURN;
    ELSIF r_mp > r_fila THEN
      RETURN QUERY SELECT d ->> 'tier', d ->> 'status', (d ->> 'current_period_end')::timestamptz,
                          (d ->> 'last_payment_at')::timestamptz, d -> 'metadata';
      RETURN;
    END IF;
  END IF;

  RETURN QUERY SELECT u.tier, u.status, u.current_period_end, u.last_payment_at, u.metadata;
END;
$function$;

-- Tableros con IA que admite HOY el plan del dueño. Sin plan vigente cuenta como
-- gratis. NULL = sin tope (tier sin límite declarado).
CREATE OR REPLACE FUNCTION public.cupo_ia(p_owner uuid)
 RETURNS integer
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT t.ia_projects
  FROM (SELECT 1) x
  LEFT JOIN LATERAL public.plan_actual(p_owner) up ON true
  LEFT JOIN public.tier_limits t ON t.tier = CASE
    WHEN public.plan_vigente(up.tier, up.status, up.current_period_end, up.last_payment_at, up.metadata)
      THEN COALESCE(up.tier, 'free')
    ELSE 'free'
  END;
$function$;

-- Cuándo se activó la IA en el tablero. Nula en los que ya la tenían: cuentan
-- como los primeros, por antigüedad del tablero.
ALTER TABLE public.projects ADD COLUMN IF NOT EXISTS ia_enabled_at timestamptz;

-- ¿Este tablero puede usar IA ahora? Encendida, con plan vigente y dentro del
-- cupo. Tras bajar de plan siguen los que se activaron antes; los demás se
-- deciden aquí, al leer, sin apagar su fila: si el dueño libera un hueco o sube
-- de plan, vuelven solos.
CREATE OR REPLACE FUNCTION public.proyecto_con_ia(p_project_id bigint)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.projects p
    LEFT JOIN LATERAL public.plan_actual(p.owner_id) up ON true
    WHERE p.id = p_project_id
      AND p.ia_enabled = true
      AND public.plan_vigente(up.tier, up.status, up.current_period_end, up.last_payment_at, up.metadata)
      AND (
        SELECT count(*)
        FROM public.projects o
        WHERE o.owner_id = p.owner_id AND o.ia_enabled = true
          AND (COALESCE(o.ia_enabled_at, '-infinity'), COALESCE(o.created_at, '-infinity'), o.id)
            < (COALESCE(p.ia_enabled_at, '-infinity'), COALESCE(p.created_at, '-infinity'), p.id)
      ) < COALESCE(public.cupo_ia(p.owner_id), 2147483647)
  );
$function$;

CREATE OR REPLACE FUNCTION public.project_has_feature(p_project_id bigint, p_feature text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.projects p
    LEFT JOIN LATERAL public.plan_actual(p.owner_id) up ON true
    LEFT JOIN public.tier_limits t ON t.tier = COALESCE(up.tier, 'free')
    WHERE p.id = p_project_id
      AND public.caller_can_see_project(p_project_id)
      AND public.proyecto_con_ia(p_project_id) -- incluye plan_vigente y el cupo
      AND p_feature = ANY(t.features)
  );
$function$;

CREATE OR REPLACE FUNCTION public.user_can_use_ia_on_project(p_project_id bigint)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.projects p
    LEFT JOIN LATERAL public.plan_actual(p.owner_id) up ON true
    WHERE p.id = p_project_id
      AND public.caller_can_see_project(p_project_id)
      AND public.proyecto_con_ia(p_project_id) -- incluye plan_vigente y el cupo
      AND COALESCE(up.tier, 'free') != 'free'
  );
$function$;

-- La heredan project_chat_quota_remaining y project_chat_consume_quota.
CREATE OR REPLACE FUNCTION public.project_chat_quota_for(p_project_id bigint)
 RETURNS integer
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT COALESCE(t.chat_msg_quota, 0)
  FROM public.projects p
  LEFT JOIN LATERAL public.plan_actual(p.owner_id) up ON true
  LEFT JOIN public.tier_limits t ON t.tier = CASE
    WHEN public.plan_vigente(up.tier, up.status, up.current_period_end, up.last_payment_at, up.metadata)
      THEN COALESCE(up.tier, 'free')
    ELSE 'free'
  END
  WHERE p.id = p_project_id;
$function$;

-- La hereda set_project_ia_enabled. Mismas columnas que antes:
--   · cancelado aún vigente → su tier y status 'active';
--   · cancelado o activo ya vencido → tier 'free' con sus límites, para que la
--     pantalla de planes deje comprar otra vez el mismo; status 'cancelled' o
--     'past_due' respectivamente;
--   · past_due y pending → igual que antes.
CREATE OR REPLACE FUNCTION public.user_ia_capacity(p_user_id uuid DEFAULT auth.uid())
 RETURNS TABLE(tier text, display_name text, status text, ia_current integer, ia_max integer, total_current integer, total_max integer, can_enable_more boolean)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  WITH fila AS (
    SELECT COALESCE(up.tier, 'free')     AS tier,
           COALESCE(up.status, 'active') AS status,
           public.plan_vigente(up.tier, up.status, up.current_period_end, up.last_payment_at, up.metadata) AS vigente
    FROM (SELECT 1) x
    LEFT JOIN LATERAL public.plan_actual(p_user_id) up ON true
  ),
  u AS (
    SELECT CASE WHEN NOT f.vigente AND f.status IN ('active', 'cancelled')
                THEN 'free' ELSE f.tier END AS tier,
           CASE WHEN f.vigente THEN 'active'
                WHEN f.status = 'active' THEN 'past_due'
                ELSE f.status END AS status,
           f.vigente
    FROM fila f
  ),
  cnt AS (
    SELECT
      COALESCE(SUM(CASE WHEN ia_enabled THEN 1 ELSE 0 END), 0)::int AS ia_curr,
      COUNT(*)::int AS total_curr
    FROM public.projects
    WHERE owner_id = p_user_id
  )
  SELECT
    u.tier,
    t.display_name,
    u.status,
    cnt.ia_curr,
    t.ia_projects,
    cnt.total_curr,
    t.total_projects,
    (u.vigente AND cnt.ia_curr < t.ia_projects) AS can_enable_more
  FROM u
  JOIN public.tier_limits t ON t.tier = u.tier
  CROSS JOIN cnt
  -- Solo tu propio plan. Preguntar por el uuid de otro devuelve cero filas.
  WHERE p_user_id = auth.uid() OR public.caller_is_service_role();
$function$;

CREATE OR REPLACE FUNCTION public.enforce_project_limit()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_tier    TEXT;
  v_limit   INTEGER;
  v_current INTEGER;
BEGIN
  -- Sin contexto de usuario (service_role / seeding): no aplicamos límite.
  IF auth.uid() IS NULL OR NEW.owner_id IS NULL THEN
    RETURN NEW;
  END IF;

  -- Solo limitamos los tableros que el propio usuario crea para sí mismo.
  IF NEW.owner_id <> auth.uid() THEN
    RETURN NEW;
  END IF;

  -- Un alta a la vez por usuario. Va en su propia sentencia: el recuento de
  -- abajo ya ve lo que confirmó quien tenía el candado.
  PERFORM pg_advisory_xact_lock(hashtextextended('cupo:' || NEW.owner_id, 0));

  -- Tier efectivo del dueño: sin fila o sin plan vigente cuenta como free.
  SELECT CASE
           WHEN public.plan_vigente(up.tier, up.status, up.current_period_end, up.last_payment_at, up.metadata)
             THEN COALESCE(up.tier, 'free')
           ELSE 'free'
         END
    INTO v_tier
  FROM (SELECT 1) x
  LEFT JOIN LATERAL public.plan_actual(NEW.owner_id) up ON true;

  SELECT total_projects INTO v_limit
  FROM public.tier_limits WHERE tier = v_tier;
  v_limit := COALESCE(v_limit, 1);

  SELECT COUNT(*) INTO v_current
  FROM public.projects WHERE owner_id = NEW.owner_id;

  IF v_current >= v_limit THEN
    RAISE EXCEPTION 'Llegaste al límite de % tablero(s) del plan %. Sube de plan para crear más.', v_limit, v_tier
      USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$function$;

-- Igual que la anterior salvo tres cosas: un tablero sin dueño no es de nadie
-- (con `<>` la comparación con nulo no bloqueaba y cualquiera podía tomarlo), el
-- cupo se comprueba con un candado por usuario y se anota cuándo se activó.
CREATE OR REPLACE FUNCTION public.set_project_ia_enabled(p_project_id bigint, p_enabled boolean)
 RETURNS public.projects
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  uid UUID := auth.uid();
  proj public.projects;
  cap RECORD;
BEGIN
  IF uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '28000';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('cupo:' || uid, 0));

  SELECT * INTO proj FROM public.projects WHERE id = p_project_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Project not found' USING ERRCODE = 'P0002';
  END IF;
  IF proj.owner_id IS DISTINCT FROM uid THEN
    RAISE EXCEPTION 'Only the project owner can toggle IA' USING ERRCODE = '42501';
  END IF;

  IF p_enabled = true AND proj.ia_enabled = false THEN
    SELECT * INTO cap FROM public.user_ia_capacity(uid);
    IF NOT cap.can_enable_more THEN
      IF cap.tier = 'free' THEN
        RAISE EXCEPTION 'El plan Gratis no incluye IA en proyectos. Sube a Pro Solo o superior.'
          USING ERRCODE = 'P0001';
      ELSIF cap.status <> 'active' THEN
        RAISE EXCEPTION 'Tu suscripción no está activa (status: %).', cap.status
          USING ERRCODE = 'P0001';
      ELSE
        RAISE EXCEPTION 'Llegaste al límite de % proyectos con IA del plan %. Sube de tier o desactiva IA en otro proyecto.',
          cap.ia_max, cap.display_name
          USING ERRCODE = 'P0001';
      END IF;
    END IF;
  END IF;

  UPDATE public.projects
     SET ia_enabled = p_enabled,
         ia_enabled_at = CASE WHEN NOT p_enabled THEN NULL
                              WHEN ia_enabled THEN ia_enabled_at
                              ELSE clock_timestamp() END
   WHERE id = p_project_id RETURNING * INTO proj;
  RETURN proj;
END;
$function$;

-- ── 1b. Consumo de IA por dueño (V3) ─────────────────────────────────────────
-- Sin clave foránea a projects a propósito: borrar y recrear el tablero no
-- devuelve cupo.

-- Mensajes de chat del mes. Sustituye a chat_monthly_usage, que contaba por
-- tablero y se borraba con él.
CREATE TABLE IF NOT EXISTS public.chat_uso_duenio (
  owner_id   uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  period     date NOT NULL,
  used       integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, period)
);
ALTER TABLE public.chat_uso_duenio ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.chat_uso_duenio FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.chat_uso_duenio TO service_role;
COMMENT ON TABLE public.chat_uso_duenio IS
  'Mensajes de chat IA por dueño y mes. Solo service_role: RLS activa y sin políticas a propósito.';

-- El mes en curso arranca con el tablero más usado, no con la suma: nadie pierde
-- de golpe mensajes que ayer tenía.
INSERT INTO public.chat_uso_duenio (owner_id, period, used)
SELECT p.owner_id, u.period, max(u.used)
FROM public.chat_monthly_usage u
JOIN public.projects p ON p.id = u.project_id
WHERE p.owner_id IS NOT NULL AND u.period = date_trunc('month', now())::date
GROUP BY 1, 2
ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION public.project_chat_consume_quota(p_project_id bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_quota  INT;
  v_owner  UUID;
  v_period DATE := date_trunc('month', NOW())::date;
  v_used   INT;
BEGIN
  v_quota := public.project_chat_quota_for(p_project_id);
  SELECT owner_id INTO v_owner FROM public.projects WHERE id = p_project_id;
  IF v_owner IS NULL OR COALESCE(v_quota, 0) <= 0 THEN
    RETURN jsonb_build_object('allowed', false, 'quota', 0, 'used', 0, 'remaining', 0);
  END IF;

  -- Incremento atómico: con el tope alcanzado el WHERE es falso y no hay fila.
  INSERT INTO public.chat_uso_duenio AS c (owner_id, period, used)
  VALUES (v_owner, v_period, 1)
  ON CONFLICT (owner_id, period) DO UPDATE
    SET used = c.used + 1, updated_at = NOW()
    WHERE c.used < v_quota
  RETURNING c.used INTO v_used;

  IF v_used IS NULL THEN
    SELECT c.used INTO v_used FROM public.chat_uso_duenio c
    WHERE c.owner_id = v_owner AND c.period = v_period;
    RETURN jsonb_build_object('allowed', false, 'quota', v_quota,
      'used', COALESCE(v_used, v_quota), 'remaining', 0);
  END IF;

  RETURN jsonb_build_object('allowed', true, 'quota', v_quota,
    'used', v_used, 'remaining', GREATEST(v_quota - v_used, 0));
END;
$function$;

CREATE OR REPLACE FUNCTION public.project_chat_quota_remaining(p_project_id bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_quota INT;
  v_used  INT;
BEGIN
  IF NOT public.caller_can_see_project(p_project_id) THEN
    RAISE EXCEPTION 'No tienes acceso a este tablero' USING ERRCODE = '42501';
  END IF;

  v_quota := public.project_chat_quota_for(p_project_id);
  SELECT c.used INTO v_used
  FROM public.projects p
  JOIN public.chat_uso_duenio c ON c.owner_id = p.owner_id
  WHERE p.id = p_project_id AND c.period = date_trunc('month', NOW())::date;
  v_used := COALESCE(v_used, 0);
  RETURN jsonb_build_object('quota', v_quota, 'used', v_used,
    'remaining', GREATEST(v_quota - v_used, 0));
END;
$function$;

CREATE OR REPLACE FUNCTION public.project_chat_release_quota(p_project_id bigint)
 RETURNS void
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  UPDATE public.chat_uso_duenio c
     SET used = GREATEST(c.used - 1, 0), updated_at = NOW()
    FROM public.projects p
   WHERE p.id = p_project_id AND c.owner_id = p.owner_id
     AND c.period = date_trunc('month', NOW())::date;
$function$;

-- Registro de generaciones: topes de Evolución e informes por dueño, costo de
-- las que fallan y copia del informe que generó el servidor (la que se envía).
CREATE TABLE IF NOT EXISTS public.uso_ia (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner_id       uuid REFERENCES auth.users(id) ON DELETE CASCADE,
  project_id     bigint,                        -- sin clave foránea a propósito
  user_id        uuid,                          -- quien lo pidió; nulo = cron
  clase          text NOT NULL,                 -- evolucion | cron:<tipo> | informe:<tipo> | chat
  estado         text NOT NULL DEFAULT 'ok' CHECK (estado IN ('en_curso', 'ok', 'fallido', 'anulado')),
  clave          text UNIQUE,                   -- evita contar dos veces lo mismo
  periodo_inicio date,
  periodo_fin    date,
  modelo         text,
  tokens_input   integer,
  tokens_output  integer,
  cost_usd       numeric(12, 6),
  detalle        text,
  html           text,
  creado_en      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS uso_ia_owner_idx   ON public.uso_ia (owner_id, clase, creado_en DESC);
CREATE INDEX IF NOT EXISTS uso_ia_project_idx ON public.uso_ia (project_id, clase, creado_en DESC);
ALTER TABLE public.uso_ia ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.uso_ia FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.uso_ia TO service_role;
COMMENT ON TABLE public.uso_ia IS
  'Generaciones de IA por dueño. Solo service_role: RLS activa y sin políticas a propósito.';

-- Pide turno para UN informe programado. Topes, contados en días de Colombia:
--   · por tablero y tipo: uno al día, y tres intentos;
--   · por dueño y tipo, según el cupo de tableros con IA de su plan: semanal, uno
--     por tablero cada 7 días; scrum, dos; mensual, uno por mes. Mover el día
--     programado o recrear el tablero no da turnos de más.
-- Devuelve { permitido, motivo, id }; el cron cierra la fila con ese id.
CREATE OR REPLACE FUNCTION public.reservar_informe(p_project_id bigint, p_tipo text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_owner    uuid;
  v_cupo     integer;
  v_hoy      date := (now() AT TIME ZONE 'America/Bogota')::date;
  v_desde    date;
  v_clase    text := 'cron:' || p_tipo;
  v_por_tab  integer := CASE p_tipo WHEN 'scrum' THEN 2 ELSE 1 END;
  n          record;
  v_id       bigint;
BEGIN
  SELECT owner_id INTO v_owner FROM public.projects WHERE id = p_project_id;
  IF v_owner IS NULL OR NOT public.proyecto_con_ia(p_project_id) THEN
    RETURN jsonb_build_object('permitido', false, 'motivo', 'sin_plan');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('cupo:' || v_owner, 0));

  v_cupo  := COALESCE(public.cupo_ia(v_owner), 100000);
  v_desde := CASE p_tipo WHEN 'monthly_team' THEN date_trunc('month', v_hoy)::date ELSE v_hoy - 6 END;

  SELECT
    count(*) FILTER (WHERE d = v_hoy AND project_id = p_project_id AND estado <> 'fallido') AS hoy_tablero,
    count(*) FILTER (WHERE d = v_hoy AND project_id = p_project_id)                         AS intentos_tablero,
    count(*) FILTER (WHERE d = v_hoy)                                                       AS intentos_duenio,
    count(*) FILTER (WHERE estado <> 'fallido')                                             AS periodo_duenio
  INTO n
  FROM (
    SELECT project_id, estado, (creado_en AT TIME ZONE 'America/Bogota')::date AS d
    FROM public.uso_ia
    WHERE owner_id = v_owner AND clase = v_clase AND estado <> 'anulado'
      AND creado_en >= (v_desde::timestamp AT TIME ZONE 'America/Bogota')
  ) u;

  IF n.hoy_tablero >= 1 THEN
    RETURN jsonb_build_object('permitido', false, 'motivo', 'tope_diario');
  ELSIF n.intentos_tablero >= 3 OR n.intentos_duenio >= 3 * v_cupo THEN
    RETURN jsonb_build_object('permitido', false, 'motivo', 'tope_reintentos');
  ELSIF n.periodo_duenio >= v_por_tab * v_cupo THEN
    RETURN jsonb_build_object('permitido', false, 'motivo', 'tope_periodo');
  END IF;

  INSERT INTO public.uso_ia (owner_id, project_id, clase, estado)
  VALUES (v_owner, p_project_id, v_clase, 'en_curso') RETURNING id INTO v_id;
  RETURN jsonb_build_object('permitido', true, 'motivo', NULL, 'id', v_id);
END;
$function$;

-- ── 2. projects: escritura solo en las columnas que la app usa (S6) ──────────
-- ia_enabled solo cambia por set_project_ia_enabled(), que aplica el cupo.
-- El REVOKE de tabla también retira los permisos por columna anteriores.
REVOKE INSERT, UPDATE ON public.projects FROM authenticated;
GRANT INSERT (name, description, config, owner_id) ON public.projects TO authenticated;
GRANT UPDATE (config) ON public.projects TO authenticated;

DROP POLICY IF EXISTS "projects_insert_owner" ON public.projects;
CREATE POLICY "projects_insert_owner" ON public.projects
  FOR INSERT TO authenticated
  WITH CHECK (owner_id = auth.uid());

-- ── 3. last_sent: el usuario solo puede marcar "enviado ahora" (S3) ──────────
-- SECURITY INVOKER a propósito: current_user es el rol real de la petición.
CREATE OR REPLACE FUNCTION public.guarda_last_sent()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
DECLARE
  v_nuevo    timestamptz;
  v_anterior timestamptz;
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;  -- cron (service_role) y administración
  END IF;

  IF TG_OP = 'UPDATE' THEN
    -- Mover la fila a otro proyecto o tipo dejaría libre el hueco para recrearla
    -- con last_sent nulo.
    IF NEW.project_id IS DISTINCT FROM OLD.project_id
       OR to_jsonb(NEW) -> 'report_type' IS DISTINCT FROM to_jsonb(OLD) -> 'report_type' THEN
      RAISE EXCEPTION 'No se puede cambiar el proyecto ni el tipo de una configuración de informe'
        USING ERRCODE = '42501';
    END IF;
    -- Guardar la configuración sin tocar la marca, sea cual sea su valor.
    IF NEW.last_sent IS NOT DISTINCT FROM OLD.last_sent THEN
      RETURN NEW;
    END IF;
    IF NEW.last_sent IS NULL THEN
      RAISE EXCEPTION 'last_sent no se puede borrar' USING ERRCODE = '42501';
    END IF;
    -- En email_config la columna es TEXT: un valor heredado ilegible no cuenta.
    BEGIN
      v_anterior := OLD.last_sent::timestamptz;
    EXCEPTION WHEN data_exception THEN
      v_anterior := NULL;
    END;
  ELSIF NEW.last_sent IS NULL THEN
    RETURN NEW;  -- configuración nueva, o upsert que acabará en UPDATE
  END IF;

  BEGIN
    v_nuevo := NEW.last_sent::timestamptz;
  EXCEPTION WHEN data_exception THEN
    RAISE EXCEPTION 'last_sent no es una fecha válida' USING ERRCODE = '22007';
  END;

  IF v_nuevo > now() + INTERVAL '5 minutes' THEN
    RAISE EXCEPTION 'last_sent no puede estar en el futuro' USING ERRCODE = '22023';
  END IF;
  -- Una marca heredada en el futuro no debe impedir registrar un envío.
  IF v_anterior <= now() AND v_nuevo < v_anterior THEN
    RAISE EXCEPTION 'last_sent no puede retroceder' USING ERRCODE = '22023';
  END IF;

  -- Se guarda la hora del servidor. En TEXT, con el formato de toISOString():
  -- el cron compara esa columna como texto.
  IF TG_TABLE_NAME = 'email_config' THEN
    NEW.last_sent := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  ELSE
    NEW.last_sent := now();
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE TRIGGER report_configs_guarda_last_sent
  BEFORE INSERT OR UPDATE ON public.report_configs
  FOR EACH ROW EXECUTE FUNCTION public.guarda_last_sent();

CREATE OR REPLACE TRIGGER email_config_guarda_last_sent
  BEFORE INSERT OR UPDATE ON public.email_config
  FOR EACH ROW EXECUTE FUNCTION public.guarda_last_sent();

-- Borrar y volver a crear la fila también vaciaría last_sent. La app no borra en
-- estas tablas; el borrado en cascada de un proyecto no usa este permiso.
REVOKE DELETE, TRUNCATE ON public.report_configs, public.email_config FROM authenticated;

-- ── 4. Reserva de Evolución (S8) ─────────────────────────────────────────────
-- Una fila por proyecto. reserved_at: generación en curso. consumed_at: última
-- generación terminada, se haya guardado o no en user_evolutions.
CREATE TABLE IF NOT EXISTS public.evolution_reservations (
  project_id  bigint PRIMARY KEY REFERENCES public.projects(id) ON DELETE CASCADE,
  reserved_at timestamptz,
  consumed_at timestamptz,
  reserva     uuid                              -- de quién es la reserva en curso
);
ALTER TABLE public.evolution_reservations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.evolution_reservations FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.evolution_reservations TO service_role;
COMMENT ON TABLE public.evolution_reservations IS
  'Reservas de Evolución. Solo service_role: RLS activa y sin políticas a propósito.';

-- Lo ya generado cuenta también para su dueño, aunque luego borre el tablero.
INSERT INTO public.uso_ia (owner_id, project_id, clase, clave, creado_en)
SELECT p.owner_id, e.project_id, 'evolucion', 'historico:' || e.id, e.generated_at
FROM public.user_evolutions e
JOIN public.projects p ON p.id = e.project_id
WHERE p.owner_id IS NOT NULL AND e.generated_at > now() - INTERVAL '60 days'
  AND NOT EXISTS (SELECT 1 FROM public.uso_ia u
                  WHERE u.clase = 'evolucion' AND u.project_id = e.project_id
                    AND u.creado_en BETWEEN e.generated_at - INTERVAL '1 hour' AND e.generated_at)
ON CONFLICT DO NOTHING;

-- Cálculo del límite de 60 días, sin comprobar quién pregunta: uso interno. Por
-- tablero, uno cada 60 días; por dueño, tantos como tableros con IA admite su
-- plan en ese plazo, para que recrear el tablero no dé turnos de más.
CREATE OR REPLACE FUNCTION public.evolucion_disponible(p_project_id bigint)
 RETURNS TABLE(can_generate boolean, last_generated_at timestamp with time zone, next_available_at timestamp with time zone, days_remaining integer, reason text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  WITH last AS (
    SELECT GREATEST(
      (SELECT MAX(generated_at) FROM public.user_evolutions WHERE project_id = p_project_id),
      (SELECT consumed_at FROM public.evolution_reservations WHERE project_id = p_project_id),
      (SELECT u.creado_en
         FROM public.projects p
         JOIN public.uso_ia u ON u.owner_id = p.owner_id AND u.clase = 'evolucion' AND u.estado = 'ok'
        WHERE p.id = p_project_id
        ORDER BY u.creado_en DESC
       OFFSET (SELECT GREATEST(COALESCE(public.cupo_ia(p2.owner_id), 100000), 1) - 1
                 FROM public.projects p2 WHERE p2.id = p_project_id)
        LIMIT 1)
    ) AS last_at
  )
  SELECT
    CASE
      WHEN last.last_at IS NULL THEN true
      WHEN last.last_at + INTERVAL '60 days' <= NOW() THEN true
      ELSE false
    END AS can_generate,
    last.last_at AS last_generated_at,
    CASE
      WHEN last.last_at IS NULL THEN NULL
      ELSE last.last_at + INTERVAL '60 days'
    END AS next_available_at,
    CASE
      WHEN last.last_at IS NULL THEN 0
      ELSE GREATEST(0, EXTRACT(DAY FROM (last.last_at + INTERVAL '60 days' - NOW()))::int)
    END AS days_remaining,
    CASE
      WHEN last.last_at IS NULL THEN 'Primera vez disponible'
      WHEN last.last_at + INTERVAL '60 days' <= NOW() THEN 'Disponible para regenerar'
      ELSE 'Debe esperar 60 dias desde el ultimo evolutivo para evitar costos repetidos'
    END AS reason
  FROM last;
$function$;

CREATE OR REPLACE FUNCTION public.can_generate_evolution(p_project_id bigint)
 RETURNS TABLE(can_generate boolean, last_generated_at timestamp with time zone, next_available_at timestamp with time zone, days_remaining integer, reason text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT e.* FROM public.evolucion_disponible(p_project_id) e
  -- Quien no tiene nada que ver con el tablero recibe cero filas.
  WHERE public.caller_can_see_project(p_project_id);
$function$;

-- Reserva el turno ANTES de llamar al modelo. Devuelve una fila con la misma
-- forma que can_generate_evolution más `reserva`, que identifica el turno al
-- consumirlo o liberarlo; can_generate=true significa "reservado".
CREATE OR REPLACE FUNCTION public.reservar_evolucion(p_project_id bigint)
 RETURNS TABLE(can_generate boolean, last_generated_at timestamp with time zone, next_available_at timestamp with time zone, days_remaining integer, reason text, reserva uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_owner     uuid;
  v_reservada timestamptz;
  v_en_curso  integer;
  v_recientes integer;
BEGIN
  SELECT p.owner_id INTO v_owner FROM public.projects p WHERE p.id = p_project_id;
  -- El candado va en su propia sentencia: la siguiente ya ve lo que confirmó
  -- quien lo tenía. Por dueño, porque el tope también lo es.
  PERFORM pg_advisory_xact_lock(hashtextextended('evolucion:' || COALESCE(v_owner::text, p_project_id::text), 0));

  SELECT * INTO can_generate, last_generated_at, next_available_at, days_remaining, reason
  FROM public.evolucion_disponible(p_project_id);

  IF can_generate THEN
    SELECT r.reserved_at INTO v_reservada
    FROM public.evolution_reservations r WHERE r.project_id = p_project_id;

    -- Turnos que el dueño ya gastó o tiene en marcha en OTROS tableros.
    SELECT count(*) INTO v_en_curso
    FROM public.evolution_reservations r JOIN public.projects p ON p.id = r.project_id
    WHERE p.owner_id = v_owner AND r.project_id <> p_project_id
      AND r.reserved_at + INTERVAL '15 minutes' > now();
    SELECT count(*) INTO v_recientes
    FROM public.uso_ia u
    WHERE u.owner_id = v_owner AND u.clase = 'evolucion' AND u.estado = 'ok'
      AND u.creado_en + INTERVAL '60 days' > now();

    IF v_reservada + INTERVAL '15 minutes' > now() THEN
      can_generate      := false;
      next_available_at := v_reservada + INTERVAL '15 minutes';
      reason            := 'Ya hay un evolutivo generandose en este proyecto';
    ELSIF v_en_curso > 0
      AND v_en_curso + v_recientes >= GREATEST(COALESCE(public.cupo_ia(v_owner), 100000), 1) THEN
      can_generate      := false;
      next_available_at := now() + INTERVAL '15 minutes';
      reason            := 'Ya hay evolutivos generandose en tus otros tableros';
    ELSE
      reserva := gen_random_uuid();
      INSERT INTO public.evolution_reservations AS r (project_id, reserved_at, reserva)
      VALUES (p_project_id, now(), reservar_evolucion.reserva)
      ON CONFLICT ON CONSTRAINT evolution_reservations_pkey
        DO UPDATE SET reserved_at = now(), reserva = EXCLUDED.reserva;
    END IF;
  END IF;

  RETURN NEXT;
END;
$function$;

-- El modelo terminó: la reserva pasa a contar 60 días aunque el navegador no
-- guarde el resultado. Sin este paso caducaría a los 15 minutos. Si el turno ya
-- caducó y lo tiene otra petición, la generación cuenta igual, pero el turno
-- ajeno sigue en pie. Sin p_reserva actúa sobre el que haya.
CREATE OR REPLACE FUNCTION public.consumir_evolucion(p_project_id bigint, p_reserva uuid DEFAULT NULL)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  INSERT INTO public.evolution_reservations AS r (project_id, consumed_at)
  VALUES (p_project_id, now())
  ON CONFLICT (project_id) DO UPDATE SET
    consumed_at = now(),
    reserved_at = CASE WHEN p_reserva IS NULL OR r.reserva = p_reserva THEN NULL ELSE r.reserved_at END,
    reserva     = CASE WHEN p_reserva IS NULL OR r.reserva = p_reserva THEN NULL ELSE r.reserva END;

  INSERT INTO public.uso_ia (owner_id, project_id, clase, clave)
  SELECT p.owner_id, p.id, 'evolucion', p_reserva::text
  FROM public.projects p WHERE p.id = p_project_id
  ON CONFLICT (clave) DO NOTHING;
END;
$function$;

-- El modelo falló: se devuelve el turno propio. No borra una generación
-- consumida ni suelta el turno de otra petición.
CREATE OR REPLACE FUNCTION public.liberar_evolucion(p_project_id bigint, p_reserva uuid DEFAULT NULL)
 RETURNS void
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  UPDATE public.evolution_reservations r SET reserved_at = NULL, reserva = NULL
   WHERE r.project_id = p_project_id AND (p_reserva IS NULL OR r.reserva = p_reserva);
$function$;

-- ── 5. is_super_user solo lo cambia el dueño del tablero (B2) ────────────────
-- Los permisos por columna no distinguen dueño de miembro; por eso un trigger.
CREATE OR REPLACE FUNCTION public.guarda_super_user()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') OR public.is_project_owner(NEW.project_id) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW.is_super_user := false;
  ELSIF NEW.is_super_user IS DISTINCT FROM OLD.is_super_user
     -- Traer una ficha de otro tablero propio traería también su marca.
     OR NEW.project_id IS DISTINCT FROM OLD.project_id THEN
    RAISE EXCEPTION 'Solo el dueño del tablero puede cambiar el super usuario' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE TRIGGER participants_guarda_super_user
  BEFORE INSERT OR UPDATE ON public.participants
  FOR EACH ROW EXECUTE FUNCTION public.guarda_super_user();

-- ── 6. Índices que consultan las políticas en cada petición ──────────────────
CREATE INDEX IF NOT EXISTS project_members_user_id_idx     ON public.project_members (user_id);
CREATE INDEX IF NOT EXISTS project_members_email_lower_idx ON public.project_members (lower(email));
CREATE INDEX IF NOT EXISTS projects_owner_id_idx           ON public.projects (owner_id);

-- Retros por abrir, para el cron: sprints cerrados o vencidos hace más de 3 días,
-- terminados en los últimos p_dias, sin periodo de retro y con team_pulse en el plan.
-- Primero los tableros con plan y después sus sprints, tres como mucho por tablero:
-- los de una cuenta gratis no se leen. Se reparte por turnos entre dueños y, dentro
-- de cada turno, van antes los que antes salen del plazo.
CREATE INDEX IF NOT EXISTS sprints_project_end_idx ON public.sprints (project_id, end_date);
CREATE OR REPLACE FUNCTION public.retros_pendientes(p_dias integer, p_limite integer)
 RETURNS TABLE(sprint_id bigint, motivo text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  WITH duenos AS MATERIALIZED (  -- el plan se calcula una vez por dueño, no por tablero
    SELECT o.owner_id, COALESCE(t.ia_projects, 2147483647) AS cupo
    FROM (SELECT DISTINCT p.owner_id FROM public.projects p WHERE p.ia_enabled) o
    JOIN LATERAL public.plan_actual(o.owner_id) up ON up.tier <> 'free'
    JOIN public.tier_limits t ON t.tier = up.tier
    WHERE public.plan_vigente(up.tier, up.status, up.current_period_end, up.last_payment_at, up.metadata)
      AND 'team_pulse' = ANY (t.features)
  ),
  con_ia AS MATERIALIZED (  -- mismo orden y cupo que proyecto_con_ia
    SELECT p.id, p.owner_id, d.cupo,
           row_number() OVER (PARTITION BY p.owner_id
             ORDER BY COALESCE(p.ia_enabled_at, '-infinity'), COALESCE(p.created_at, '-infinity'), p.id) AS puesto
    FROM duenos d
    JOIN public.projects p ON p.owner_id = d.owner_id AND p.ia_enabled
  ),
  tableros AS MATERIALIZED (
    SELECT c.id, c.owner_id FROM con_ia c WHERE c.puesto <= c.cupo AND public.caller_can_see_project(c.id)
  ),
  por_abrir AS (
    SELECT s.id, s.status, s.end_date,
           row_number() OVER (PARTITION BY t.owner_id ORDER BY s.end_date, s.id) AS turno
    FROM tableros t
    CROSS JOIN (SELECT (now() AT TIME ZONE 'America/Bogota')::date AS hoy) f
    CROSS JOIN LATERAL (
      SELECT x.id, x.status, x.end_date FROM public.sprints x
      WHERE x.project_id = t.id
        AND x.end_date >= f.hoy - p_dias
        AND (x.status = 'closed' OR x.end_date <= f.hoy - 3)
        AND NOT EXISTS (SELECT 1 FROM public.sprint_retro_periods r WHERE r.sprint_id = x.id)
      ORDER BY x.end_date, x.id
      LIMIT 3
    ) s
  )
  SELECT a.id, CASE WHEN a.status = 'closed' THEN 'sprint_closed' ELSE 'end_date_passed' END
  FROM por_abrir a
  ORDER BY a.turno, a.end_date, a.id
  LIMIT p_limite;
$function$;
REVOKE ALL ON FUNCTION public.mp_vigente_debajo(jsonb), public.plan_fin(timestamptz, timestamptz, jsonb),
  public.plan_rango(text, text, timestamptz, timestamptz, jsonb)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.retros_pendientes(integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.retros_pendientes(integer, integer) TO service_role;

-- ── 7. Funciones con privilegios: cerradas salvo lista (B1) ──────────────────
-- Va al final para alcanzar también las creadas arriba.
DO $$
DECLARE
  r RECORD;
  v_fn TEXT;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS firma, pg_has_role(current_user, p.proowner, 'USAGE') AS propia
    FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.prosecdef
      AND p.prokind = 'f'
      AND NOT EXISTS (SELECT 1 FROM pg_depend d
                      WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
  LOOP
    IF NOT r.propia THEN
      RAISE WARNING 'sin permiso para cerrar %: revisar a mano', r.firma;
      CONTINUE;
    END IF;
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', r.firma);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', r.firma);
  END LOOP;

  FOREACH v_fn IN ARRAY ARRAY[
    -- las ejecutan las políticas RLS con el rol del usuario
    'is_project_member(bigint)',
    'is_project_owner(bigint)',
    'has_project_role(bigint, text[])',
    -- las llama el navegador
    'claim_task_id()',
    'create_project_secure(text, text, jsonb)',
    'join_project_by_invite_code(text)',
    'my_role_in_project(bigint)',
    'owner_boards_overview()',
    'project_can_use_chat(bigint)',
    'project_can_use_evolutivo(bigint)',
    'project_chat_quota_remaining(bigint)',
    'project_has_feature(bigint, text)',
    'project_members_with_role(bigint)',
    'set_project_ia_enabled(bigint, boolean)',
    'set_project_member_role(bigint, uuid, text)',
    'sprint_retro_pending_for_user(uuid)',
    'sync_my_name_across_projects(text)',
    'team_pulse_for_project(bigint)',
    'user_ia_capacity(uuid)',
    'whoami_diag()',
    -- las llama la API con el token del usuario
    'can_generate_evolution(bigint)',
    'check_rate_limit(text, integer, integer)',
    'participant_days_active(bigint, text)',
    'user_can_use_ia_on_project(bigint)'
  ] LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO authenticated', v_fn);
  END LOOP;

  -- Auxiliares y triggers nuevos sin privilegios elevados: tampoco son API.
  FOREACH v_fn IN ARRAY ARRAY[
    'fin_dia_colombia(timestamptz)',
    'plan_vigente(text, text, timestamptz, timestamptz, jsonb, timestamptz)',
    'guarda_last_sent()',
    'guarda_super_user()'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC, anon, authenticated', v_fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO service_role', v_fn);
  END LOOP;
END $$;

-- Lo nuevo nace cerrado. El EXECUTE de PUBLIC es un valor global de Postgres:
-- con IN SCHEMA no se puede quitar, por eso la primera línea va sin esquema.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated;

-- Correos y planes de todas las cuentas: solo administración.
REVOKE ALL ON public.admin_user_plans FROM PUBLIC, anon, authenticated;

COMMIT;
