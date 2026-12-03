-- Leave existing competitors and their history intact if names need manual reconciliation.
DO $$
BEGIN
	CREATE UNIQUE INDEX "competitors_project_lower_name_uq" ON "competitors" USING btree ("project_id", lower("name"));
EXCEPTION WHEN unique_violation THEN
	RAISE EXCEPTION USING
		ERRCODE = '23505',
		MESSAGE = 'Case-insensitive competitor names require resolving existing duplicates first.',
		HINT = 'Review competitors grouped by project_id and lower(name) with count(*) > 1.';
END;
$$;
--> statement-breakpoint
DROP INDEX "competitors_project_name_uq";
