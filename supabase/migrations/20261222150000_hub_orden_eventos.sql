-- ─────────────────────────────────────────────────────────────────────────────
-- HUB: REGISTRO DE HECHOS (B9) — el plan sale del conjunto de avisos, no del
-- último que llegó.
--
-- Cada cobro, cancelación, pausa, reactivación y reembolso del Hub se guarda una
-- vez en hub_suscripcion_hechos y el plan de users_premium se recalcula desde
-- todos. El mismo conjunto da el mismo resultado en cualquier orden y repetido.
--
-- ORDEN: después de 20261222140000 y ANTES que la API nueva. La API publicada
-- sigue escribiendo users_premium como siempre: un disparador convierte su
-- escritura en un hecho y proyecta el resultado. Una pausa por mora no es un
-- hecho: la API no la guarda y todo queda como estaba.
--
-- NO TOCA cortesías (grant=comp) ni planes puestos a mano, salvo que llegue un cobro
-- vigente del Hub. Con las dos vías a la vez la fila solo guarda una y la otra no se
-- pierde: el plan de Mercado Pago queda en metadata.mp_debajo y el del Hub sale de los
-- hechos (resumido, para la pantalla, en metadata.hub_debajo). Cuál vale, el mayor, no
-- lo dice la fila: lo decide plan_actual (20261222140000) en cada lectura.
-- IDEMPOTENTE.
--
-- REVERSIÓN: borrar los triggers users_premium_hub_hechos y
-- hub_suscripcion_hechos_aplica, las funciones hub_* de este archivo y, si se
-- quiere, la tabla. users_premium conserva su último estado.
-- ─────────────────────────────────────────────────────────────────────────────

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.hub_suscripcion_hechos (
  user_id         uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  evento_id       text NOT NULL,
  tipo            text NOT NULL CHECK (tipo IN ('cobro', 'cancelacion', 'pausa', 'reactivacion', 'reembolso')),
  suscripcion_id  text,          -- nulo en los avisos del Hub anterior
  fecha           timestamptz,   -- cuándo ocurrió, según el Hub
  periodo_inicio  timestamptz,   -- solo cobro
  periodo_fin     timestamptz,   -- solo cobro
  tier            text,          -- solo cobro
  evento_original text,          -- solo reembolso: evento_id del cobro devuelto
  datos           jsonb NOT NULL DEFAULT '{}'::jsonb,
  creado_en       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, evento_id),
  CHECK (tipo <> 'cobro' OR tier IS NOT NULL),
  CHECK (tipo <> 'reembolso' OR evento_original IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS hub_hechos_suscripcion_idx ON public.hub_suscripcion_hechos (suscripcion_id);
CREATE INDEX IF NOT EXISTS hub_hechos_evento_idx      ON public.hub_suscripcion_hechos (evento_id);
ALTER TABLE public.hub_suscripcion_hechos ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.hub_suscripcion_hechos FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.hub_suscripcion_hechos TO service_role;
COMMENT ON TABLE public.hub_suscripcion_hechos IS
  'Avisos del Hub, uno por fila; solo se añade. Solo service_role: RLS activa y sin políticas a propósito.';

-- Último segundo del último día pagado en Colombia (04:59:59 UTC del siguiente).
-- Las 00:00 UTC exactas son una fecha sin hora (ver fin_dia_colombia); las 05:00
-- UTC exactas son la medianoche que cierra el día anterior, no un día más.
CREATE OR REPLACE FUNCTION public.hub_fin_periodo(p_instante timestamptz)
 RETURNS timestamptz
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  SELECT public.fin_dia_colombia(CASE
      WHEN (p_instante AT TIME ZONE 'UTC')::time = TIME '00:00' THEN p_instante
      ELSE p_instante - INTERVAL '1 second'
    END) - INTERVAL '1 second';
$function$;

-- Texto → fecha; ilegible o vacío → nulo. Un aviso con la fecha rota no debe
-- impedir aplicar un cobro.
CREATE OR REPLACE FUNCTION public.hub_a_fecha(p_texto text)
 RETURNS timestamptz
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public'
AS $function$
BEGIN
  RETURN NULLIF(p_texto, '')::timestamptz;
EXCEPTION WHEN data_exception THEN
  RETURN NULL;
END;
$function$;

-- ── Los cobros de un usuario, con lo que les pasó después ────────────────────
-- baja: por qué el cobro ya no sostiene un plan activo.
--   · cancelación de su suscripción: definitiva;
--   · última pausa que le afecta sin reactivación posterior: en pausa. Le afecta
--     si es de su suscripción y no es anterior a su periodo (un cobro cuyo periodo
--     empezó después de la pausa la levanta). hub_periodo es la fecha UTC del pago:
--     de noche en Colombia ya es el día siguiente, y por eso no pasa del pago;
--   · reactivación con el periodo ya vencido: sin acceso hasta otro cobro;
--   · devuelto un cobro posterior de esa suscripción: queda lo que cubría este,
--     sin gracia.
-- sigue: si su suscripción puede volver a cobrar. 'cobra' mientras no conste su
-- cancelación ni una pausa sin levantar; devolver un cobro no es darse de baja.
-- Si el cobro o el aviso no traen suscripcion_id, se aplica por fecha: solo lo
-- ocurrido desde ese cobro. Una fecha ausente cuenta como la más antigua.
-- En plpgsql, como la siguiente, para no planificar la consulta en cada llamada.
CREATE OR REPLACE FUNCTION public.hub_cobros(p_user_id uuid)
 RETURNS TABLE(evento_id text, suscripcion_id text, tier text, datos jsonb, creado_en timestamptz,
               periodo_fin timestamptz, emitido timestamptz, fin_efectivo timestamptz,
               devuelto boolean, baja text, sigue text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
#variable_conflict use_column
BEGIN
  RETURN QUERY
  WITH h AS (
    SELECT * FROM public.hub_suscripcion_hechos WHERE user_id = p_user_id
  ),
  cobros AS (
    SELECT c.*,
      COALESCE(c.fecha, c.periodo_inicio) AS emitido,
      COALESCE(c.periodo_fin,
               public.hub_fin_periodo(COALESCE(c.fecha, c.periodo_inicio, c.creado_en) + INTERVAL '1 month')) AS fin_efectivo,
      EXISTS (SELECT 1 FROM h r WHERE r.tipo = 'reembolso' AND r.evento_original = c.evento_id) AS devuelto,
      EXISTS (
        SELECT 1 FROM h b WHERE b.tipo = 'cancelacion' AND (
          b.suscripcion_id = c.suscripcion_id
          OR ((b.suscripcion_id IS NULL OR c.suscripcion_id IS NULL)
              AND (b.fecha IS NULL OR COALESCE(c.fecha, c.periodo_inicio) IS NULL
                   OR b.fecha >= COALESCE(c.fecha, c.periodo_inicio))))) AS cancelado
    FROM h c WHERE c.tipo = 'cobro'
  )
  SELECT c.evento_id, c.suscripcion_id, c.tier, c.datos, c.creado_en, c.periodo_fin, c.emitido, c.fin_efectivo, c.devuelto,
    CASE
      WHEN c.cancelado THEN 'cancelacion'
      WHEN pz.evento_id IS NOT NULL
       AND (re.evento_id IS NULL OR COALESCE(re.fecha, '-infinity') > c.fin_efectivo) THEN 'pausa'
      WHEN EXISTS (
        SELECT 1 FROM cobros d
        WHERE d.devuelto AND (d.fin_efectivo, COALESCE(d.emitido, '-infinity')) > (c.fin_efectivo, COALESCE(c.emitido, '-infinity'))
          AND (d.suscripcion_id = c.suscripcion_id OR d.suscripcion_id IS NULL OR c.suscripcion_id IS NULL)
      ) THEN 'reembolso'
    END,
    CASE WHEN c.cancelado THEN NULL
         WHEN pz.evento_id IS NOT NULL AND re.evento_id IS NULL THEN 'pausa'
         ELSE 'cobra' END
  FROM cobros c
  LEFT JOIN LATERAL (
    SELECT p.evento_id, p.fecha FROM h p
    WHERE p.tipo = 'pausa' AND (
      (p.suscripcion_id = c.suscripcion_id
         AND (p.fecha IS NULL OR p.fecha >= COALESCE(LEAST(c.periodo_inicio, c.emitido), '-infinity')))
      OR ((p.suscripcion_id IS NULL OR c.suscripcion_id IS NULL)
         AND (p.fecha IS NULL OR c.emitido IS NULL OR p.fecha >= c.emitido)))
    ORDER BY COALESCE(p.fecha, '-infinity') DESC, p.evento_id COLLATE "C" DESC LIMIT 1
  ) pz ON true
  LEFT JOIN LATERAL (
    SELECT r.evento_id, r.fecha FROM h r
    WHERE r.tipo = 'reactivacion' AND pz.evento_id IS NOT NULL
      AND (r.suscripcion_id = c.suscripcion_id OR r.suscripcion_id IS NULL OR c.suscripcion_id IS NULL)
      AND (COALESCE(r.fecha, '-infinity'), r.evento_id COLLATE "C")
        > (COALESCE(pz.fecha, '-infinity'), pz.evento_id COLLATE "C")
    ORDER BY COALESCE(r.fecha, '-infinity'), r.evento_id COLLATE "C" LIMIT 1
  ) re ON true;
END;
$function$;

-- ¿Tiene alguna suscripción del Hub que pueda volver a cobrarle? Basta una, aunque
-- otra ya cancelada llegue más lejos. Con p_en_pausa cuenta también la pausada con
-- días pagados: no está cancelada.
CREATE OR REPLACE FUNCTION public.hub_sigue_vivo(p_user_id uuid, p_en_pausa boolean DEFAULT false)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.hub_cobros(p_user_id) c
    WHERE c.sigue = 'cobra' OR (p_en_pausa AND c.sigue = 'pausa' AND NOT c.devuelto AND c.fin_efectivo > now()));
$function$;

-- ── El plan que resulta de TODOS los hechos de un usuario ────────────────────
-- Entre cobros vivos (sin baja y sin vencer) sostiene el plan el más reciente. Uno
-- con baja solo le gana si es posterior y llega más lejos: conserva lo pagado. Sin
-- ninguno vivo, el que llega más lejos. Los devueltos no cuentan.
CREATE OR REPLACE FUNCTION public.hub_plan_proyectado(p_user_id uuid)
 RETURNS TABLE(tier text, status text, fin timestamptz, ultimo_pago timestamptz, meta jsonb)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
#variable_conflict use_column
BEGIN
  RETURN QUERY
  WITH cobros AS (
    SELECT * FROM public.hub_cobros(p_user_id)
  ),
  evaluados AS (
    SELECT * FROM cobros WHERE NOT devuelto
  ),
  sostiene AS (
    SELECT * FROM evaluados e
    WHERE NOT EXISTS (
      SELECT 1 FROM evaluados v
      WHERE v.baja IS NULL AND v.fin_efectivo > now()
        AND ((COALESCE(v.emitido, '-infinity'), v.evento_id COLLATE "C")
               > (COALESCE(e.emitido, '-infinity'), e.evento_id COLLATE "C")
             OR (e.baja IS NOT NULL AND v.fin_efectivo > e.fin_efectivo)))
    ORDER BY fin_efectivo DESC, (baja IS NULL) DESC, emitido DESC NULLS LAST, evento_id COLLATE "C" DESC
    LIMIT 1
  )
  SELECT s.tier,
         CASE WHEN s.baja IS NULL THEN 'active' ELSE 'cancelled' END,
         s.fin_efectivo,  -- un cobro sin fecha de fin paga un mes, no para siempre
         COALESCE(s.emitido, s.creado_en),
         s.datos || jsonb_build_object(
           'provider', 'wompi-hub', 'hub_evento_id', s.evento_id, 'hub_suscripcion_id', s.suscripcion_id,
           'baja', s.baja,
           'last_event', CASE s.baja WHEN 'cancelacion' THEN 'suscripcion.cancelada'
                                     WHEN 'pausa'       THEN 'suscripcion.pausada'
                                     WHEN 'reembolso'   THEN 'pago.reembolsado'
                                     ELSE 'suscripcion.cobrada' END)
  FROM sostiene s
  UNION ALL
  -- Todos los cobros conocidos están devueltos: sin plan.
  (SELECT 'free', 'cancelled', c.periodo_fin, COALESCE(c.emitido, c.creado_en),
          c.datos || jsonb_build_object(
            'provider', 'wompi-hub', 'hub_evento_id', c.evento_id, 'hub_suscripcion_id', c.suscripcion_id,
            'baja', 'reembolso', 'last_event', 'pago.reembolsado')
   FROM cobros c
   WHERE NOT EXISTS (SELECT 1 FROM sostiene)
   ORDER BY c.fin_efectivo DESC, c.emitido DESC NULLS LAST, c.evento_id COLLATE "C" DESC
   LIMIT 1);
END;
$function$;

-- Lo que api/mp-webhook.js anota de las suscripciones del usuario (allí, CLAVES_MP).
-- La API del Hub escribe metadata entera: sin esto se perdería cuáles siguen vivas.
CREATE OR REPLACE FUNCTION public.claves_mp()
 RETURNS text[]
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public'
AS $function$
  SELECT ARRAY['mp_intentos', 'mp_pendiente', 'mp_retiradas', 'mp_desde', 'mp_devueltos', 'mp_sin_origen'];
$function$;

-- metadata de una fila que no es del Hub, con el resumen del plan del Hub que tenga
-- debajo: la pantalla no puede leer los hechos y debe decir que también se cobra.
CREATE OR REPLACE FUNCTION public.con_hub_debajo(p_user_id uuid, p_meta jsonb)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  SELECT (p_meta - 'hub_debajo') || COALESCE((
    SELECT jsonb_build_object('hub_debajo', jsonb_build_object(
      'tier', p.tier, 'status', p.status, 'current_period_end', p.fin, 'baja', p.meta -> 'baja'))
    FROM public.hub_plan_proyectado(p_user_id) p
    WHERE public.plan_vigente(p.tier, p.status, p.fin, p.ultimo_pago, p.meta) AND p.tier <> 'free'), '{}');
$function$;

-- metadata con el plan de Mercado Pago de la fila guardado en mp_debajo, para que un
-- plan del Hub ocupe la fila sin perderlo. Vencido, en mora o de baja también: sus
-- renovaciones siguen llegando, y si consta la baja hay que poder decirlo. Nula si la
-- fila no es un plan suyo.
CREATE OR REPLACE FUNCTION public.mp_a_debajo(u public.users_premium)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  SELECT (SELECT COALESCE(jsonb_object_agg(k, v), '{}') FROM jsonb_each(u.metadata) e(k, v)
           WHERE k = ANY (public.claves_mp()))
    || jsonb_build_object('mp_debajo', jsonb_build_object(
      'tier', u.tier, 'status', u.status, 'current_period_end', u.current_period_end,
      'last_payment_at', u.last_payment_at, 'mp_preapproval_id', u.mp_preapproval_id,
      'metadata', u.metadata - public.claves_mp() - 'hub_debajo'))
  WHERE u.mp_preapproval_id IS NOT NULL
    AND (u.tier <> 'free' OR u.metadata ->> 'baja' = 'cancelacion')
    AND u.metadata ->> 'provider' IS DISTINCT FROM 'wompi-hub' AND COALESCE(u.metadata ->> 'grant', '') <> 'comp';
$function$;

-- Qué plan ocupa la fila: el del Hub, salvo que ya no dé acceso y el de Mercado Pago que
-- quedó debajo sí (devolver el cobro del Hub no quita lo pagado por la otra vía).
-- p_meta y meta son la metadata completa de la fila.
DROP FUNCTION IF EXISTS public.hub_o_mp_debajo(text, text, timestamptz, timestamptz, jsonb);
CREATE OR REPLACE FUNCTION public.hub_o_mp_debajo(
  p_user_id uuid, p_tier text, p_status text, p_fin timestamptz, p_ultimo_pago timestamptz, p_meta jsonb)
 RETURNS TABLE(tier text, status text, fin timestamptz, ultimo_pago timestamptz, meta jsonb, mp_id text)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  WITH d AS (
    SELECT x ->> 'tier' AS tier, x ->> 'status' AS status, (x ->> 'current_period_end')::timestamptz AS fin,
           (x ->> 'last_payment_at')::timestamptz AS ultimo_pago, x -> 'metadata' AS meta, x ->> 'mp_preapproval_id' AS mp_id
    FROM (SELECT p_meta -> 'mp_debajo' AS x) y
    WHERE jsonb_typeof(x) = 'object'
  ),
  mp AS (
    SELECT d.tier, d.status, d.fin, d.ultimo_pago,
           (SELECT COALESCE(jsonb_object_agg(k, v), '{}') FROM jsonb_each(p_meta) e(k, v)
             WHERE k = ANY (public.claves_mp())) || COALESCE(d.meta, '{}') AS meta,
           d.mp_id
    FROM d
    WHERE d.tier <> 'free' AND public.plan_vigente(d.tier, d.status, d.fin, d.ultimo_pago, d.meta)
      AND NOT public.plan_vigente(p_tier, p_status, p_fin, p_ultimo_pago, p_meta)
  )
  SELECT mp.tier, mp.status, mp.fin, mp.ultimo_pago, public.con_hub_debajo(p_user_id, mp.meta), mp.mp_id FROM mp
  UNION ALL
  SELECT p_tier, p_status, p_fin, p_ultimo_pago, p_meta, NULL WHERE NOT EXISTS (SELECT 1 FROM mp);
$function$;

-- ── Escritura de la API en users_premium → hecho + proyección ────────────────
-- Candados: el alta y los hechos sueltos toman primero el del usuario y luego la
-- fila; una actualización solo la fila. En ese orden no hay interbloqueo, y quien
-- espera recalcula viendo lo que confirmó el otro.
CREATE OR REPLACE FUNCTION public.hub_registrar_desde_plan()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_evento text := NEW.metadata ->> 'last_event';
  v_id     text := NEW.metadata ->> 'hub_evento_id';
  v_sub    text := NEW.metadata ->> 'hub_suscripcion_id';
  v_dev    text := NEW.metadata ->> 'hub_refund_evento_id';
  v_nuevo  boolean := TG_OP = 'INSERT';
  v_repetido boolean := false;
  v_mp     jsonb;  -- ver mp_a_debajo
  v_avisado timestamptz := NEW.last_payment_at;
  p        record;
BEGIN
  -- Una compra de Mercado Pago pasa por encima de un plan del Hub.
  IF TG_OP = 'UPDATE' AND current_setting('app.hub_proyeccion', true) IS DISTINCT FROM 'on'
     AND OLD.metadata ->> 'provider' = 'wompi-hub' AND NEW.metadata ->> 'provider' = 'mercadopago' THEN
    NEW.metadata := public.con_hub_debajo(NEW.user_id, NEW.metadata);
    RETURN NEW;
  END IF;

  IF current_setting('app.hub_proyeccion', true) = 'on'
     OR NEW.metadata ->> 'provider' IS DISTINCT FROM 'wompi-hub'
     OR NEW.metadata ->> 'grant' = 'comp'
     OR v_id IS NULL
     OR COALESCE(v_evento, '') NOT IN ('suscripcion.cobrada', 'pago.reembolsado') THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('hub:' || NEW.user_id, 0));
    IF EXISTS (SELECT 1 FROM public.users_premium WHERE user_id = NEW.user_id) THEN
      RETURN NEW;  -- upsert: lo resuelve el disparador de UPDATE
    END IF;
  ELSE
    -- hub_fecha solo la trae la escritura de la API (aviso nuevo o repetido).
    v_nuevo := NEW.metadata ? 'hub_fecha' OR (v_evento, v_id, v_dev) IS DISTINCT FROM
      (OLD.metadata ->> 'last_event', OLD.metadata ->> 'hub_evento_id', OLD.metadata ->> 'hub_refund_evento_id');
  END IF;
  -- Un cambio que no trae aviso nuevo (ajuste a mano, anotación) no se recalcula.
  IF NOT v_nuevo THEN RETURN NEW; END IF;

  PERFORM set_config('app.hub_proyeccion', 'on', true);

  IF v_evento = 'suscripcion.cobrada' THEN
    INSERT INTO public.hub_suscripcion_hechos
      (user_id, evento_id, tipo, suscripcion_id, fecha, periodo_inicio, periodo_fin, tier, datos)
    VALUES (NEW.user_id, v_id, 'cobro', v_sub,
      -- La API nueva dice si el aviso no traía fecha; la publicada no lo distingue.
      CASE WHEN NEW.metadata ? 'hub_fecha' THEN public.hub_a_fecha(NEW.metadata ->> 'hub_fecha') ELSE NEW.last_payment_at END,
      public.hub_a_fecha(left(NEW.metadata ->> 'hub_periodo', 10) || ' 00:00:00-05'),
      public.hub_fin_periodo(NEW.current_period_end), NEW.tier,
      jsonb_strip_nulls(jsonb_build_object('hub_periodo', NEW.metadata -> 'hub_periodo',
        'plan_nombre', NEW.metadata -> 'plan_nombre', 'monto_cop', NEW.metadata -> 'monto_cop')))
    ON CONFLICT DO NOTHING;
    v_repetido := NOT FOUND;

    -- Avisos que llegaron antes de saber de quién era esta suscripción.
    WITH aparcados AS (
      UPDATE public.hub_eventos_sin_resolver s SET resuelto = true
      WHERE NOT s.resuelto
        AND s.evento_tipo IN ('suscripcion.cancelada', 'suscripcion.pausada', 'suscripcion.reactivada', 'pago.reembolsado')
        AND NOT (s.evento_tipo = 'suscripcion.pausada' AND COALESCE(s.payload ->> 'motivo', '') = 'morosidad')
        AND (s.payload ->> 'suscripcion_id' = v_sub
             OR (s.evento_tipo = 'pago.reembolsado' AND s.payload ->> 'evento_id_original' = v_id))
      RETURNING s.evento_id, s.evento_tipo, s.payload
    )
    INSERT INTO public.hub_suscripcion_hechos (user_id, evento_id, tipo, suscripcion_id, fecha, evento_original, datos)
    SELECT NEW.user_id, a.evento_id,
      CASE a.evento_tipo WHEN 'suscripcion.cancelada' THEN 'cancelacion' WHEN 'suscripcion.pausada' THEN 'pausa'
                         WHEN 'suscripcion.reactivada' THEN 'reactivacion' ELSE 'reembolso' END,
      a.payload ->> 'suscripcion_id', public.hub_a_fecha(a.payload ->> 'fecha'),
      a.payload ->> 'evento_id_original', jsonb_strip_nulls(jsonb_build_object('motivo', a.payload -> 'motivo'))
    FROM aparcados a
    WHERE a.evento_tipo <> 'pago.reembolsado' OR a.payload ->> 'evento_id_original' IS NOT NULL
    ON CONFLICT DO NOTHING;
  ELSIF v_evento = 'pago.reembolsado' AND v_dev IS NOT NULL THEN
    INSERT INTO public.hub_suscripcion_hechos (user_id, evento_id, tipo, suscripcion_id, fecha, evento_original)
    VALUES (NEW.user_id, v_dev, 'reembolso', v_sub, public.hub_a_fecha(NEW.metadata ->> 'reembolsado_en'), v_id)
    ON CONFLICT DO NOTHING;
  END IF;

  SELECT * INTO p FROM public.hub_plan_proyectado(NEW.user_id);
  PERFORM set_config('app.hub_proyeccion', 'off', true);
  IF p.tier IS NULL THEN RETURN NEW; END IF;

  IF TG_OP = 'UPDATE' THEN v_mp := public.mp_a_debajo(OLD); END IF;
  IF TG_OP = 'UPDATE' AND OLD.tier <> 'free'
     AND (OLD.metadata ->> 'provider' IS DISTINCT FROM 'wompi-hub' OR OLD.metadata ->> 'grant' = 'comp')
     AND public.plan_vigente(OLD.tier, OLD.status, OLD.current_period_end, OLD.last_payment_at, OLD.metadata) THEN
    -- Una cortesía o un plan puesto a mano solo lo quita un cobro del Hub nuevo, vigente
    -- y posterior al último pago anotado. Se mira la fecha del aviso: el plan calculado
    -- puede venir de otro cobro, que ya estaba cuando se dio la cortesía. La cortesía no
    -- guarda cuándo se dio: vale la última escritura de la fila.
    IF v_mp IS NULL AND (v_repetido OR p.status <> 'active' OR p.fin < now()
         OR v_avisado < OLD.last_payment_at
         OR (OLD.metadata ->> 'grant' = 'comp' AND v_avisado < OLD.updated_at)
         OR COALESCE(public.hub_fin_periodo(NEW.current_period_end),
                     public.hub_fin_periodo(v_avisado + INTERVAL '1 month')) < now()) THEN
      RETURN OLD;
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' AND v_evento = 'suscripcion.cobrada' THEN
    -- La metadata del aviso llega entera: se conserva lo de Mercado Pago y el plan suyo
    -- que hubiera.
    NEW.metadata := NEW.metadata || (
      SELECT COALESCE(jsonb_object_agg(k, v), '{}') FROM jsonb_each(OLD.metadata) e(k, v)
      WHERE k = ANY (public.claves_mp() || 'mp_debajo'::text));
    NEW.metadata := NEW.metadata || COALESCE(v_mp, '{}');
  END IF;

  SELECT * INTO p FROM public.hub_o_mp_debajo(NEW.user_id, p.tier, p.status, p.fin, p.ultimo_pago, (NEW.metadata - 'hub_fecha') || p.meta);
  NEW.tier               := p.tier;
  NEW.status             := p.status;
  NEW.current_period_end := p.fin;
  NEW.last_payment_at    := p.ultimo_pago;
  NEW.metadata           := p.meta;
  NEW.mp_preapproval_id  := COALESCE(p.mp_id, NEW.mp_preapproval_id);
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE TRIGGER users_premium_hub_hechos
  BEFORE INSERT OR UPDATE ON public.users_premium
  FOR EACH ROW EXECUTE FUNCTION public.hub_registrar_desde_plan();

-- ── Hecho suelto (cancelación, pausa, reactivación, reembolso) → plan ────────
CREATE OR REPLACE FUNCTION public.hub_aplicar_hecho()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  u public.users_premium;
  p record;
BEGIN
  IF current_setting('app.hub_proyeccion', true) = 'on' THEN RETURN NULL; END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('hub:' || NEW.user_id, 0));
  SELECT * INTO u FROM public.users_premium WHERE user_id = NEW.user_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;  -- queda anotado y cuenta cuando llegue un cobro
  IF u.metadata ->> 'provider' IS DISTINCT FROM 'wompi-hub' OR u.metadata ->> 'grant' = 'comp' THEN
    -- La fila es de otra vía: solo cambia el resumen de lo que tiene debajo.
    IF u.mp_preapproval_id IS NOT NULL OR u.metadata ? 'hub_debajo' THEN
      UPDATE public.users_premium SET metadata = public.con_hub_debajo(NEW.user_id, u.metadata)
      WHERE user_id = NEW.user_id AND metadata IS DISTINCT FROM public.con_hub_debajo(NEW.user_id, u.metadata);
    END IF;
    RETURN NULL;
  END IF;

  SELECT * INTO p FROM public.hub_plan_proyectado(NEW.user_id);
  IF NOT FOUND THEN RETURN NULL; END IF;

  -- Mismo cobro de antes: se conservan tier y fecha tal como están en la fila.
  IF p.tier <> 'free' AND u.tier <> 'free' AND u.metadata ->> 'hub_evento_id' = p.meta ->> 'hub_evento_id' THEN
    p.tier := u.tier;
    p.fin  := COALESCE(u.current_period_end, p.fin);
  END IF;
  SELECT * INTO p FROM public.hub_o_mp_debajo(NEW.user_id, p.tier, p.status, p.fin, p.ultimo_pago, u.metadata || p.meta);

  PERFORM set_config('app.hub_proyeccion', 'on', true);
  UPDATE public.users_premium SET
    tier = p.tier, status = p.status, current_period_end = p.fin, last_payment_at = p.ultimo_pago,
    metadata = p.meta, mp_preapproval_id = COALESCE(p.mp_id, u.mp_preapproval_id)
  WHERE user_id = NEW.user_id;
  PERFORM set_config('app.hub_proyeccion', 'off', true);
  RETURN NULL;
END;
$function$;

CREATE OR REPLACE TRIGGER hub_suscripcion_hechos_aplica
  AFTER INSERT ON public.hub_suscripcion_hechos
  FOR EACH ROW EXECUTE FUNCTION public.hub_aplicar_hecho();

-- ── Siembra: el plan actual del Hub es el primer hecho ───────────────────────
-- Con la fecha tal cual está. No escribe en users_premium: nadie gana ni pierde
-- días. Fuera las cortesías.
SELECT set_config('app.hub_proyeccion', 'on', true);

INSERT INTO public.hub_suscripcion_hechos
  (user_id, evento_id, tipo, suscripcion_id, fecha, periodo_inicio, periodo_fin, tier, datos)
SELECT up.user_id, COALESCE(up.metadata ->> 'hub_evento_id', 'local:' || up.user_id), 'cobro',
  up.metadata ->> 'hub_suscripcion_id', up.last_payment_at,
  public.hub_a_fecha(left(up.metadata ->> 'hub_periodo', 10) || ' 00:00:00-05'),
  up.current_period_end, up.tier,
  jsonb_strip_nulls(jsonb_build_object('hub_periodo', up.metadata -> 'hub_periodo',
    'plan_nombre', up.metadata -> 'plan_nombre', 'monto_cop', up.metadata -> 'monto_cop'))
FROM public.users_premium up
WHERE up.metadata ->> 'provider' = 'wompi-hub'
  AND COALESCE(up.metadata ->> 'grant', '') <> 'comp'
  AND (up.status = 'active' OR up.metadata ->> 'hub_refund_evento_id' IS NOT NULL)
ON CONFLICT DO NOTHING;

INSERT INTO public.hub_suscripcion_hechos (user_id, evento_id, tipo, fecha, evento_original)
SELECT up.user_id, up.metadata ->> 'hub_refund_evento_id', 'reembolso',
  public.hub_a_fecha(up.metadata ->> 'reembolsado_en'), up.metadata ->> 'hub_evento_id'
FROM public.users_premium up
WHERE up.metadata ->> 'provider' = 'wompi-hub'
  AND COALESCE(up.metadata ->> 'grant', '') <> 'comp'
  AND up.metadata ->> 'hub_refund_evento_id' IS NOT NULL
  AND up.metadata ->> 'hub_evento_id' IS NOT NULL
  AND up.metadata ->> 'last_event' = 'pago.reembolsado'
ON CONFLICT DO NOTHING;

SELECT set_config('app.hub_proyeccion', 'off', true);

-- ── Permisos ─────────────────────────────────────────────────────────────────
DO $$
DECLARE v_fn TEXT;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY[
    'hub_fin_periodo(timestamptz)',
    'hub_a_fecha(text)',
    'hub_cobros(uuid)',
    'hub_sigue_vivo(uuid, boolean)',
    'hub_plan_proyectado(uuid)',
    'claves_mp()',
    'con_hub_debajo(uuid, jsonb)',
    'mp_a_debajo(public.users_premium)',
    'hub_o_mp_debajo(uuid, text, text, timestamptz, timestamptz, jsonb)',
    'hub_registrar_desde_plan()',
    'hub_aplicar_hecho()'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC, anon, authenticated', v_fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO service_role', v_fn);
  END LOOP;
END $$;

COMMIT;
