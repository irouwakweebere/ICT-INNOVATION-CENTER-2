-- CMS sign-in data must never be readable through Supabase's public roles.
-- These views are used by the CMS server with a service_role/secret key only.
-- The base tables already use RLS; security_invoker also prevents an accidental
-- public grant on a view from bypassing the base-table privileges.
BEGIN;

GRANT USAGE ON SCHEMA ict TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ict.cms_users, ict.cms_sessions, ict.password_resets TO service_role;

REVOKE ALL PRIVILEGES ON TABLE public.ict_cms_users, public.ict_cms_sessions, public.ict_password_resets FROM PUBLIC, anon, authenticated;
REVOKE ALL PRIVILEGES ON TABLE ict.cms_users, ict.cms_sessions, ict.password_resets FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.ict_cms_users, public.ict_cms_sessions, public.ict_password_resets TO service_role;

ALTER VIEW public.ict_cms_users SET (security_invoker = true);
ALTER VIEW public.ict_cms_sessions SET (security_invoker = true);
ALTER VIEW public.ict_password_resets SET (security_invoker = true);

COMMIT;
