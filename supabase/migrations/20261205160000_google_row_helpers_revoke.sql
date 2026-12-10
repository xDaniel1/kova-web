-- The bucket helpers google_row and google_row_rank (20261205120000) are only called from inside the
-- security-definer bucket functions, which run as their owner. Like those functions, they aren't for
-- API roles: execute is revoked from public, anon and authenticated (service_role keeps its own
-- grant, which nothing needs; the owner is unaffected). No behaviour changes.
revoke all on function public.google_row(text, text) from public, anon, authenticated;
revoke all on function public.google_row_rank(text) from public, anon, authenticated;
