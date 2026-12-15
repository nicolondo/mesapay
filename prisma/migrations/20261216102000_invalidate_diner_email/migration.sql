BEGIN;
SET LOCAL lock_timeout='5s';

-- El perfil actual no permite editar el correo. Tampoco una corrección
-- administrativa puede trasladar la prueba de un buzón a otro.
CREATE FUNCTION invalidate_diner_email() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."emailVerifiedAt" := NULL;
  NEW."billingCustomerId" := NULL;
  NEW."verifiedCustomerHash" := NULL;
  UPDATE "DinerSession" SET "revokedAt" = CURRENT_TIMESTAMP
    WHERE "dinerId" = OLD.id AND "revokedAt" IS NULL;
  UPDATE "DinerMagicLink" SET "usedAt" = CURRENT_TIMESTAMP
    WHERE "dinerId" = OLD.id AND "usedAt" IS NULL;
  RETURN NEW;
END;
$$;

CREATE TRIGGER diner_email_changed BEFORE UPDATE OF email ON "Diner"
  FOR EACH ROW WHEN (lower(trim(OLD.email)) IS DISTINCT FROM lower(trim(NEW.email)))
  EXECUTE FUNCTION invalidate_diner_email();
COMMIT;
