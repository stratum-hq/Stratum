-- Migration 034: Make the trigger of migration 024 restorable from a dump.
--
-- pg_restore runs with an empty search_path. The WHEN clause of 024 compared
-- two ltree values, whose operator belongs to the ltree extension and is not
-- found there, so CREATE TRIGGER failed. Without --exit-on-error, pg_restore
-- went on and left the database without the trigger. The text operator is in
-- pg_catalog, which is always searched.
DROP TRIGGER IF EXISTS propagate_tenant_ancestry_ltree ON tenants;
CREATE TRIGGER propagate_tenant_ancestry_ltree
  AFTER UPDATE OF parent_id, slug ON tenants
  FOR EACH ROW
  WHEN (OLD.ancestry_ltree::text IS DISTINCT FROM NEW.ancestry_ltree::text)
  EXECUTE FUNCTION propagate_ancestry_ltree();
