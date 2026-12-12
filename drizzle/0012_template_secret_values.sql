-- Templates copied an application's environment whole, values of variables
-- marked secret included, and a shared template is readable by every user.
-- New templates no longer store those values (src/lib/server/template-environment.ts);
-- this empties them in templates saved before that. A block that is not a JSON
-- array cannot be redacted per variable and is dropped, as it is for new ones.
UPDATE `application_templates`
SET `environment` = CASE
  WHEN json_valid(`environment`) AND json_type(`environment`) = 'array' THEN (
    SELECT json_group_array(
      CASE
        WHEN json_type(`value`) = 'object' AND json_extract(`value`, '$.secret') IN (1, 'true')
          THEN json_set(`value`, '$.value', '')
        ELSE json(`value`)
      END
    )
    FROM json_each(`application_templates`.`environment`)
  )
  ELSE NULL
END
WHERE `environment` IS NOT NULL;
