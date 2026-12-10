-- Sólo datos. Desplegar primero la versión que reconoce el concepto manual.
-- La bitácora identifica también el alta única: una repetición respeta bajas,
-- cambios de tarifa y desactivaciones posteriores del contador.
DO $migration$
DECLARE
  tenant text;
  concept "RetentionConcept"%ROWTYPE;
  label text;
  base_name CONSTANT text := 'Retención en la fuente (1%)';
  suffix integer;
  action text;
  previous_active boolean;
  previous_rate bigint;
  summary text;
  snapshot jsonb;
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  FOR tenant IN
    SELECT "restaurantId" FROM "AccountingConfig"
    WHERE "retentionConceptsSeededAt" IS NOT NULL ORDER BY "restaurantId"
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('retention-seed:' || tenant, 0));
    IF EXISTS (SELECT 1 FROM "AuditEvent" WHERE id = 'retention-1pct:' || tenant) THEN
      CONTINUE;
    END IF;

    SELECT * INTO concept FROM "RetentionConcept"
    WHERE "restaurantId" = tenant AND kind = 'retefuente'
      AND ("ratePpm" = 10000 OR ("ratePpm" IS NULL AND "rateBps" = 100))
    ORDER BY active DESC, "createdAt", id LIMIT 1 FOR UPDATE;

    previous_active := concept.active;
    -- La aplicación lee bps si una versión vieja lo editó sin actualizar ppm.
    previous_rate := concept."rateBps"::bigint * 100;
    IF concept.id IS NULL THEN
      label := base_name;
      suffix := 1;
      -- Misma normalización que normalizeConceptName, sin instalar extensiones.
      WHILE EXISTS (
        SELECT 1 FROM "RetentionConcept"
        WHERE "restaurantId" = tenant AND kind = 'retefuente'
          AND trim(regexp_replace(lower(regexp_replace(normalize(name, NFD),
            U&'[\0300-\036f]', '', 'g')), '[[:space:]]+', ' ', 'g')) =
            regexp_replace(lower(normalize(label, NFD)), U&'[\0300-\036f]', '', 'g')
      ) LOOP
        suffix := suffix + 1;
        label := base_name || ' (' || suffix || ')';
      END LOOP;

      INSERT INTO "RetentionConcept"
        (id, "restaurantId", kind, name, "ratePpm", "rateBps", base, "thresholdUvt", "accountCode", "catalogKey", active)
      VALUES ('retefuente-1pct:' || tenant, tenant, 'retefuente', label, 10000, 100, 'subtotal', 0, '236505', NULL, true)
      RETURNING * INTO concept;
      action := 'create';
      summary := 'Creó el concepto de retefuente «' || concept.name || '» (1 %)';
    ELSIF NOT concept.active OR concept."rateBps" <> 100 THEN
      -- Sólo en la fila elegida por la tarifa exacta: ambos lectores deben ver 1 %.
      UPDATE "RetentionConcept" SET active = true, "rateBps" = 100 WHERE id = concept.id RETURNING * INTO concept;
      action := 'update';
      summary := 'Editó el concepto de retefuente «' || concept.name || '» (1 %) — cambió: ' ||
        concat_ws(', ', CASE WHEN previous_rate <> 10000 THEN 'ratePpm' END, CASE WHEN NOT previous_active THEN 'active' END);
    ELSE
      -- El comercio ya lo tenía activo: conservar fila, referencias e importe.
      action := 'update';
      summary := 'Habilitó la selección manual del concepto de retefuente «' || concept.name || '» (1 %)';
    END IF;

    snapshot := jsonb_build_object('kind', concept.kind, 'name', concept.name,
      'ratePpm', coalesce(concept."ratePpm", concept."rateBps" * 100), 'base', concept.base,
      'thresholdUvt', concept."thresholdUvt", 'accountCode', concept."accountCode",
      'active', concept.active, 'catalogKey', concept."catalogKey");
    INSERT INTO "AuditEvent"
      (id, "restaurantId", kind, "actorRole", "actorEmail", "targetType", "targetId", summary, diff)
    VALUES ('retention-1pct:' || tenant, tenant, 'retention_concept.' || action,
      'system', 'system', 'retention_concept', concept.id, summary,
      jsonb_build_object('after', snapshot) || CASE WHEN previous_active IS NOT NULL
        THEN jsonb_build_object('before', snapshot || jsonb_build_object('active', previous_active, 'ratePpm', previous_rate))
        ELSE '{}'::jsonb END);
  END LOOP;
END
$migration$;
