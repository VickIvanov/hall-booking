-- Review round 3: renamed slugs stay reserved for their business, repair of deliveries parked by a lost wakeup.

-- ───────────── businesses: old slugs stay with their business ─────────────
-- A public link /b/<slug> is printed on ads and QR codes. When a business renames its slug, the old one keeps
-- pointing to it (public lookups fall back to this table) and no other tenant can claim it. A trigger, so every way
-- of creating or renaming a business (API, seed, SQL) obeys the same rule. Conflicts are raised as a unique
-- violation of businesses_slug_key, so they map to 409 SLUG_TAKEN like a live duplicate.
CREATE TABLE business_slug_history (
  slug         text PRIMARY KEY,
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX business_slug_history_business_idx ON business_slug_history (business_id);

CREATE OR REPLACE FUNCTION businesses_reserve_slug() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.slug = OLD.slug THEN
    RETURN NEW;
  END IF;
  -- Serialize writers of the same slug (both the old and the new one, in a fixed order to avoid lock cycles):
  -- a concurrent create of the slug being released waits and then sees the reservation.
  IF TG_OP = 'UPDATE' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('business-slug:' || least(OLD.slug, NEW.slug), 0));
    PERFORM pg_advisory_xact_lock(hashtextextended('business-slug:' || greatest(OLD.slug, NEW.slug), 0));
  ELSE
    PERFORM pg_advisory_xact_lock(hashtextextended('business-slug:' || NEW.slug, 0));
  END IF;
  IF EXISTS (SELECT 1 FROM business_slug_history WHERE slug = NEW.slug AND business_id <> NEW.id) THEN
    RAISE EXCEPTION 'slug "%" is reserved by another business', NEW.slug
      USING ERRCODE = 'unique_violation', CONSTRAINT = 'businesses_slug_key';
  END IF;
  -- Taking back one of its own old slugs.
  DELETE FROM business_slug_history WHERE slug = NEW.slug;
  IF TG_OP = 'UPDATE' THEN
    INSERT INTO business_slug_history (slug, business_id) VALUES (OLD.slug, OLD.id)
      ON CONFLICT (slug) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER businesses_reserve_slug BEFORE INSERT OR UPDATE OF slug ON businesses
  FOR EACH ROW EXECUTE FUNCTION businesses_reserve_slug();

-- ───────────── webhook deliveries: repair of the resume / dispatch race ─────────────
-- Before this release a delivery dispatched concurrently with resuming its endpoint could stay parked at
-- 9999-01-01 although the endpoint is active (dispatch now reads endpoints FOR SHARE). Make such rows due again.
UPDATE webhook_deliveries d SET next_attempt_at = now()
  FROM integration_endpoints e
  WHERE e.id = d.endpoint_id AND e.is_active AND d.status IN ('pending', 'failed')
    AND d.next_attempt_at >= '9999-01-01';
