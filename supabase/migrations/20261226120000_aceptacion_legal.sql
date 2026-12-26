-- ─────────────────────────────────────────────────────────────────────────────
-- ACEPTACIÓN DE TÉRMINOS Y TRATAMIENTO DE DATOS (WP-04) — pedida y guardada.
--
-- ORDEN: después de 20261222140000 (A) y 20261222150000 (B), y ANTES que el código
-- nuevo. Si se repite A, hay que repetir esta después: A quita el permiso a toda
-- función con privilegios que no conoce, también a las de aquí, y nadie podría aceptar.
-- No cambia nada de lo que existe: la app publicada sigue igual.
-- No exige la aceptación por RLS a propósito: la app publicada no sabe pedirla y
-- dejaría a todos sin poder escribir.
--
-- IDEMPOTENTE: se puede correr varias veces.
--
-- REVERSIÓN: borrar el trigger conservar_prueba_legal de auth.users y las cuatro
--   funciones de abajo. La tabla es la prueba legal: no se borra.
-- ─────────────────────────────────────────────────────────────────────────────

BEGIN;
SET LOCAL lock_timeout = '5s';

-- Sin clave foránea y con el correo copiado, a propósito: la prueba sobrevive al
-- borrado de la cuenta y sigue diciendo de quién es.
CREATE TABLE IF NOT EXISTS public.aceptaciones_legales (
  user_id         uuid NOT NULL,
  correo          text NOT NULL,
  documento       text NOT NULL CHECK (documento IN ('terminos', 'tratamiento-datos')),
  version         text NOT NULL,
  aceptado_en     timestamptz NOT NULL DEFAULT now(),
  conservar_hasta date,
  PRIMARY KEY (user_id, documento, version)
);
COMMENT ON TABLE public.aceptaciones_legales IS
  'Prueba de aceptación, una fila por documento. Solo la escribe aceptar_textos_legales().';
COMMENT ON COLUMN public.aceptaciones_legales.conservar_hasta IS
  'Último día en que se conserva. NULL: la cuenta sigue viva. La pone el borrado de la cuenta.';

ALTER TABLE public.aceptaciones_legales ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.aceptaciones_legales FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.aceptaciones_legales TO authenticated, service_role;
DROP POLICY IF EXISTS "aceptaciones_legales_select_propia" ON public.aceptaciones_legales;
CREATE POLICY "aceptaciones_legales_select_propia" ON public.aceptaciones_legales
  FOR SELECT TO authenticated USING (user_id = auth.uid());

-- ÚNICO sitio de la versión: una fila por cada texto publicado, con la medianoche
-- de Colombia en que empieza a regir. `ruta` es la carpeta de la web donde está.
CREATE OR REPLACE FUNCTION public.textos_legales_vigentes(p_momento timestamptz DEFAULT now())
 RETURNS TABLE (version text, ruta text)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  SELECT v.version, v.ruta
  FROM (VALUES
    ('2026-07-18', timestamptz '2026-07-18 00:00:00-05', '/anterior'),
    ('2027-01-10', timestamptz '2027-01-10 00:00:00-05', '')
  ) AS v(version, rige_desde, ruta)
  WHERE v.rige_desde <= p_momento
  ORDER BY v.rige_desde DESC
  LIMIT 1;
$function$;

-- ¿Quien tiene la sesión aceptó los dos textos vigentes? { aceptada, version, ruta }
CREATE OR REPLACE FUNCTION public.mi_aceptacion_legal()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Requiere una sesión' USING ERRCODE = '28000';
  END IF;
  RETURN (
    SELECT jsonb_build_object('version', t.version, 'ruta', t.ruta, 'aceptada',
      (SELECT count(*) = 2 FROM public.aceptaciones_legales a
        WHERE a.user_id = auth.uid() AND a.version = t.version))
    FROM public.textos_legales_vigentes() t);
END;
$function$;

-- Guarda la aceptación de los dos textos vigentes. p_version_vista solo se compara:
-- si la persona leyó otra versión (la pantalla quedó abierta y cambió el texto) no
-- se guarda nada y la respuesta dice aceptada = false. Repetirla no cambia la fecha.
CREATE OR REPLACE FUNCTION public.aceptar_textos_legales(p_version_vista text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  -- Uno a la vez con el borrado de la cuenta (conservar_prueba_legal): si no, la fila
  -- quedaría sin fecha límite.
  PERFORM pg_advisory_xact_lock(hashtextextended('aceptacion:' || auth.uid(), 0));
  INSERT INTO public.aceptaciones_legales (user_id, correo, documento, version)
  SELECT u.id, COALESCE(u.email, ''), d.documento, t.version
  FROM auth.users u
  CROSS JOIN public.textos_legales_vigentes() t
  CROSS JOIN (VALUES ('terminos'), ('tratamiento-datos')) AS d(documento)
  WHERE u.id = auth.uid() AND t.version = p_version_vista
  ON CONFLICT DO NOTHING;
  RETURN public.mi_aceptacion_legal();
END;
$function$;

-- Al borrar la cuenta queda la prueba, con fecha límite: 10 años si la persona pagó
-- alguna vez (también si se le devolvió) y 3 si no. Un regalo o un pago abierto sin
-- autorizar no es un pago. Si no se puede leer, 10. Nada la borra solo: con un reclamo
-- abierto, la fecha se corre a mano.
-- BEFORE: después, la cascada ya borró users_premium y hub_suscripcion_hechos.
CREATE OR REPLACE FUNCTION public.conservar_prueba_legal()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_pago boolean;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('aceptacion:' || OLD.id, 0));
  BEGIN
    v_pago := EXISTS (SELECT 1 FROM public.hub_suscripcion_hechos
        WHERE user_id = OLD.id AND tipo IN ('cobro', 'reembolso'))
      -- En metadata, los pagos de Mercado Pago que la fila ya no muestra (api/mp-webhook.js).
      OR EXISTS (SELECT 1 FROM public.users_premium
        WHERE user_id = OLD.id AND (last_payment_at IS NOT NULL
          OR metadata @? '$.**.last_payment_at ? (@ != null)'
          OR metadata @? '$.**.mp_desde ? (@ != null)'
          OR metadata @? '$.**.mp_devueltos[*]'
          OR metadata @? '$.**.mp_sin_origen[*].estado ? (@ == "approved" || @ == "refunded" || @ == "charged_back")'))
      -- Pagos que se guardan por correo.
      OR EXISTS (SELECT 1 FROM public.hub_outbox
        WHERE lower(payload ->> 'cliente_email') = lower(OLD.email))
      OR EXISTS (SELECT 1 FROM public.hub_eventos_sin_resolver
        WHERE evento_tipo IN ('suscripcion.cobrada', 'pago.reembolsado') AND lower(cliente_email) = lower(OLD.email));
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'conservar_prueba_legal: no se pudo leer si pagó, se conserva 10 años: %', SQLERRM;
    v_pago := true;
  END;
  UPDATE public.aceptaciones_legales
  SET conservar_hasta = (now() AT TIME ZONE 'America/Bogota')::date
    + CASE WHEN v_pago THEN interval '10 years' ELSE interval '3 years' END
  WHERE user_id = OLD.id AND conservar_hasta IS NULL;
  RETURN OLD;
END;
$function$;
DROP TRIGGER IF EXISTS conservar_prueba_legal ON auth.users;
CREATE TRIGGER conservar_prueba_legal BEFORE DELETE ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.conservar_prueba_legal();

REVOKE ALL ON FUNCTION public.textos_legales_vigentes(timestamptz), public.mi_aceptacion_legal(),
  public.aceptar_textos_legales(text), public.conservar_prueba_legal()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.mi_aceptacion_legal(), public.aceptar_textos_legales(text)
  TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
