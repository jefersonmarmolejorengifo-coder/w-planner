-- Utilidades de prueba. qa.p ejecuta una sentencia con el rol y el JWT de un usuario.
CREATE SCHEMA IF NOT EXISTS qa;
CREATE OR REPLACE FUNCTION qa.u(x text) RETURNS uuid LANGUAGE sql AS $$
  SELECT ('00000000-0000-0000-0000-00000000000' || x)::uuid $$;
-- La migración cierra por defecto las funciones nuevas: sin este GRANT habría 42501 falsos.
CREATE SCHEMA IF NOT EXISTS qa;
GRANT USAGE ON SCHEMA qa TO PUBLIC;
GRANT EXECUTE ON FUNCTION qa.u(text) TO PUBLIC;
DROP TABLE IF EXISTS qa.res;
CREATE TABLE qa.res (n serial, etq text, r text);

-- quien: a/b/c/d/e (usuario), 'anon' o 'svc'. Devuelve 'ok <filas>' o el SQLSTATE.
CREATE OR REPLACE FUNCTION qa.run(quien text, q text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE n bigint; r text; rol text; claims text;
BEGIN
  rol := CASE quien WHEN 'anon' THEN 'anon' WHEN 'svc' THEN 'service_role' ELSE 'authenticated' END;
  IF rol = 'authenticated' THEN
    SELECT json_build_object('sub', id, 'role', rol, 'email', email)::text INTO claims FROM auth.users WHERE id = qa.u(quien);
  ELSE
    claims := json_build_object('role', rol)::text;
  END IF;
  BEGIN
    PERFORM set_config('request.jwt.claims', claims, true);
    EXECUTE format('SET LOCAL ROLE %I', rol);
    EXECUTE q;
    GET DIAGNOSTICS n = ROW_COUNT;
    r := 'ok ' || n;
    RESET ROLE;
  EXCEPTION WHEN OTHERS THEN
    r := SQLSTATE;
  END;
  PERFORM set_config('request.jwt.claims', '', true);
  RETURN r;
END $$;

CREATE OR REPLACE FUNCTION qa.p(etq text, quien text, q text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN INSERT INTO qa.res (etq, r) VALUES (etq, qa.run(quien, q)); END $$;

-- Valor de una consulta escalar ejecutada como `quien`.
CREATE OR REPLACE FUNCTION qa.val(quien text, q text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v text; rol text; claims text;
BEGIN
  rol := CASE quien WHEN 'anon' THEN 'anon' WHEN 'svc' THEN 'service_role' ELSE 'authenticated' END;
  IF rol = 'authenticated' THEN
    SELECT json_build_object('sub', id, 'role', rol, 'email', email)::text INTO claims FROM auth.users WHERE id = qa.u(quien);
  ELSE
    claims := json_build_object('role', rol)::text;
  END IF;
  BEGIN
    PERFORM set_config('request.jwt.claims', claims, true);
    EXECUTE format('SET LOCAL ROLE %I', rol);
    EXECUTE q INTO v;
    RESET ROLE;
  EXCEPTION WHEN OTHERS THEN
    v := 'ERR ' || SQLSTATE;
  END;
  PERFORM set_config('request.jwt.claims', '', true);
  RETURN v;
END $$;

CREATE OR REPLACE FUNCTION qa.eq(etq text, got text, want text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO qa.res (etq, r)
  VALUES (etq, CASE WHEN got IS NOT DISTINCT FROM want THEN 'PASA'
                    ELSE format('FALLA: obtenido=%s esperado=%s', got, want) END);
END $$;
