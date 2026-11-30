-- Free/Premium 6.5.1: new users start Free (CANCELED, no paid period).
-- Existing ACTIVE/GRACE_PERIOD rows are left unchanged (grandfathering).
-- Limits: 3 active accounts on Free, 20 on Premium. Recurring/investments/budgets
-- creates require Premium. Do not apply this file to production from an agent;
-- the owner applies outstanding timestamped migrations.

ALTER TABLE public.users ALTER COLUMN status SET DEFAULT 'CANCELED';

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO public.users (id, default_currency, timezone, status)
  VALUES (NEW.id, 'ARS', 'America/Argentina/Buenos_Aires', 'CANCELED')
  ON CONFLICT (id) DO NOTHING;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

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
  );
$$;

CREATE OR REPLACE FUNCTION public.plan_account_limit(p_user_id UUID)
RETURNS INTEGER
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT CASE
    WHEN public.user_is_premium(p_user_id) THEN 20
    WHEN EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_user_id) THEN 3
    ELSE NULL
  END;
$$;

REVOKE ALL ON FUNCTION public.user_is_premium(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.plan_account_limit(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.user_is_premium(UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.plan_account_limit(UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.enforce_account_plan_limit()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  cap INTEGER;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    RAISE EXCEPTION 'plan_invalid_selection';
  END IF;
  IF TG_OP = 'UPDATE' AND (NOT NEW.is_active OR OLD.is_active) THEN
    RETURN NEW;
  END IF;
  IF NOT NEW.is_active THEN
    RETURN NEW;
  END IF;
  PERFORM 1 FROM public.users WHERE id = NEW.user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'plan_invalid_selection';
  END IF;
  cap := public.plan_account_limit(NEW.user_id);
  IF cap IS NULL THEN
    RAISE EXCEPTION 'plan_invalid_selection';
  END IF;
  IF (
    SELECT count(*)
    FROM public.accounts
    WHERE user_id = NEW.user_id
      AND is_active
      AND id IS DISTINCT FROM NEW.id
  ) >= cap THEN
    RAISE EXCEPTION 'plan_account_limit';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_account_plan_limit() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS enforce_account_plan_limit ON public.accounts;
CREATE TRIGGER enforce_account_plan_limit
  BEFORE INSERT OR UPDATE OF user_id, is_active
  ON public.accounts
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_account_plan_limit();

CREATE OR REPLACE FUNCTION public.enforce_recurring_plan()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    RAISE EXCEPTION 'plan_invalid_selection';
  END IF;
  IF NEW.is_active AND (TG_OP = 'INSERT' OR NOT OLD.is_active) THEN
    PERFORM 1 FROM public.users WHERE id = NEW.user_id FOR UPDATE;
    IF NOT FOUND OR NOT public.user_is_premium(NEW.user_id) THEN
      RAISE EXCEPTION 'plan_premium_required';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_recurring_plan() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS enforce_recurring_plan ON public.recurring_rules;
CREATE TRIGGER enforce_recurring_plan
  BEFORE INSERT OR UPDATE OF user_id, is_active
  ON public.recurring_rules
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_recurring_plan();

CREATE OR REPLACE FUNCTION public.enforce_premium_create()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    RAISE EXCEPTION 'plan_invalid_selection';
  END IF;
  IF TG_OP = 'INSERT' THEN
    PERFORM 1 FROM public.users WHERE id = NEW.user_id FOR UPDATE;
    IF NOT FOUND OR NOT public.user_is_premium(NEW.user_id) THEN
      RAISE EXCEPTION 'plan_premium_required';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_premium_create() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS enforce_investment_plan ON public.investments;
CREATE TRIGGER enforce_investment_plan
  BEFORE INSERT OR UPDATE OF user_id
  ON public.investments
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_premium_create();
DROP TRIGGER IF EXISTS enforce_budget_plan ON public.budgets;
CREATE TRIGGER enforce_budget_plan
  BEFORE INSERT OR UPDATE OF user_id
  ON public.budgets
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_premium_create();
