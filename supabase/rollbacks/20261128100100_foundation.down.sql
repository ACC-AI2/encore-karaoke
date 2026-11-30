-- Down for 0001: restore the default PUBLIC execute on new functions, drop the
-- private schema's trigger helper and the schema.
--
-- Leaves pg_trgm and the extensions schema in place: Supabase manages that
-- schema, and other objects may use pg_trgm. Drop it by hand if you are sure:
--   drop extension if exists pg_trgm;

alter default privileges grant execute on functions to public;
drop function if exists private.touch_updated_at();
drop schema if exists private;
