-- Premium solidario (tesis 6.2 / 6.5.1): 1 beca de 12 meses cada 4 Premium pagos
-- activos. Las becas no se cobran y no cuentan para el cupo. Al vencer, el
-- acceso vuelve a Free sin borrar datos (mismo efecto que una baja de Premium).
-- Do not apply this file to production from an agent; leave it in git.

CREATE TABLE IF NOT EXISTS public.premium_grants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  starts_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ends_at TIMESTAMPTZ NOT NULL,
  source TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  granted_by UUID,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT premium_grants_source_check CHECK (source IN ('organizacion', 'postulacion')),
  CONSTRAINT premium_grants_term_check CHECK (ends_at > starts_at)
);

CREATE INDEX IF NOT EXISTS premium_grants_user_active_idx
  ON public.premium_grants (user_id, ends_at)
  WHERE revoked_at IS NULL;

COMMENT ON TABLE public.premium_grants IS
  'Becas Premium solidario: 12 meses, mismas capacidades que Premium pago. No cuentan como suscripción paga.';

ALTER TABLE public.premium_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.premium_grants FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS premium_grants_select_own ON public.premium_grants;
CREATE POLICY premium_grants_select_own
  ON public.premium_grants
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

REVOKE ALL ON TABLE public.premium_grants FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.premium_grants TO authenticated;
GRANT ALL ON TABLE public.premium_grants TO service_role;

CREATE OR REPLACE FUNCTION public.paid_premium_count()
RETURNS INTEGER
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT count(*)::integer
  FROM public.users u
  WHERE u.status::text = 'ACTIVE'
    AND u.mp_preapproval_id IS NOT NULL;
$$;

CREATE OR REPLACE FUNCTION public.active_premium_scholarship_count()
RETURNS INTEGER
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT count(*)::integer
  FROM public.premium_grants g
  WHERE g.revoked_at IS NULL
    AND now() >= g.starts_at
    AND now() <= g.ends_at;
$$;

CREATE OR REPLACE FUNCTION public.user_has_active_premium_scholarship(p_user_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.premium_grants g
    WHERE g.user_id = p_user_id
      AND g.revoked_at IS NULL
      AND now() >= g.starts_at
      AND now() <= g.ends_at
  );
$$;

CREATE OR REPLACE FUNCTION public.user_is_premium(p_user_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.users u
    WHERE u.id = p_user_id
      AND (
        u.status::text IN ('ACTIVE', 'GRACE_PERIOD')
        OR (
          u.status::text = 'CANCELED'
          AND u.current_period_end IS NOT NULL
          AND u.current_period_end > now()
        )
      )
  )
  OR public.user_has_active_premium_scholarship(p_user_id);
$$;

CREATE OR REPLACE FUNCTION public.grant_premium_scholarship(
  p_user_id UUID,
  p_source TEXT,
  p_reason TEXT DEFAULT '',
  p_granted_by UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  caller_role TEXT := coalesce(auth.role(), '');
  v_starts TIMESTAMPTZ;
  v_ends TIMESTAMPTZ;
  v_reason TEXT := coalesce(p_reason, '');
  v_paid INTEGER;
  v_quota INTEGER;
  v_active INTEGER;
  v_row public.premium_grants%ROWTYPE;
BEGIN
  IF caller_role IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'premium_scholarship_forbidden';
  END IF;
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'premium_scholarship_user_missing';
  END IF;
  IF p_source IS DISTINCT FROM 'organizacion' AND p_source IS DISTINCT FROM 'postulacion' THEN
    RAISE EXCEPTION 'premium_scholarship_invalid_source';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('premium_solidario_quota', 0)
  );

  PERFORM 1 FROM public.users u WHERE u.id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'premium_scholarship_user_missing';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.users u
    WHERE u.id = p_user_id
      AND (
        u.status::text IN ('ACTIVE', 'GRACE_PERIOD')
        OR (
          u.status::text = 'CANCELED'
          AND u.current_period_end IS NOT NULL
          AND u.current_period_end > now()
        )
      )
  ) THEN
    RAISE EXCEPTION 'premium_scholarship_already_paid';
  END IF;

  IF public.user_has_active_premium_scholarship(p_user_id) THEN
    RAISE EXCEPTION 'premium_scholarship_already_active';
  END IF;

  v_paid := public.paid_premium_count();
  v_quota := v_paid / 4;
  v_active := public.active_premium_scholarship_count();
  IF v_active >= v_quota THEN
    RAISE EXCEPTION 'premium_scholarship_quota';
  END IF;

  v_starts := now();
  v_ends := v_starts + interval '12 months';

  INSERT INTO public.premium_grants (
    user_id, starts_at, ends_at, source, reason, granted_by
  )
  VALUES (
    p_user_id, v_starts, v_ends, p_source, v_reason, p_granted_by
  )
  RETURNING * INTO v_row;

  RETURN jsonb_build_object(
    'id', v_row.id,
    'user_id', v_row.user_id,
    'starts_at', v_row.starts_at,
    'ends_at', v_row.ends_at,
    'source', v_row.source,
    'reason', v_row.reason,
    'granted_by', v_row.granted_by
  );
END;
$$;

REVOKE ALL ON FUNCTION public.paid_premium_count() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.active_premium_scholarship_count() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.user_has_active_premium_scholarship(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.grant_premium_scholarship(UUID, TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.user_is_premium(UUID) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.paid_premium_count() TO service_role;
GRANT EXECUTE ON FUNCTION public.active_premium_scholarship_count() TO service_role;
GRANT EXECUTE ON FUNCTION public.user_has_active_premium_scholarship(UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.user_is_premium(UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.grant_premium_scholarship(UUID, TEXT, TEXT, UUID) TO service_role;

-- DOWN
-- DROP FUNCTION IF EXISTS public.grant_premium_scholarship(UUID, TEXT, TEXT, UUID);
-- DROP FUNCTION IF EXISTS public.active_premium_scholarship_count();
-- DROP FUNCTION IF EXISTS public.paid_premium_count();
-- DROP FUNCTION IF EXISTS public.user_has_active_premium_scholarship(UUID);
-- Restore user_is_premium from 20261130120000_enforce_free_premium_plan.sql
-- DROP TABLE IF EXISTS public.premium_grants;
