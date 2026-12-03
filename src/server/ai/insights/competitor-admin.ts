import "server-only";
import { and, DrizzleQueryError, eq, sql } from "drizzle-orm";
import postgres from "postgres";
import { z } from "zod";
import { db } from "@/server/db/client";
import { competitors, projects } from "@/server/db/schema";
import { normalizeDomain, isValidDomain } from "@/server/projects";
import { brandNames } from "./brands";
import { dismissedBrands } from "./competitors";
import { recomputeTrackedPositions } from "@/server/ai/analysis/tracked-positions";

export const competitorSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(80),
  domain: z.string().trim().max(253).optional().nullable(),
  aliases: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
  tracked: z.boolean().optional(),
});

/** An input error whose message can be shown to the caller. */
export class CompetitorAdminError extends Error {}

export type CompetitorInput = {
  name: string;
  domain?: string | null;
  aliases?: string[];
  tracked?: boolean;
  source?: "manual" | "auto" | "import";
};

function cleanDomain(input: string | null | undefined): string | null {
  if (!input?.trim()) return null;
  const d = normalizeDomain(input);
  if (!isValidDomain(d)) throw new CompetitorAdminError("Please enter a valid domain, e.g. example.com");
  return d;
}

function cleanAliases(list: string[] | undefined, name: string): string[] {
  return [...new Set((list ?? []).map((a) => a.trim()).filter((a) => a && a.toLowerCase() !== name.toLowerCase()))].slice(0, 20);
}

type HistoryExecutor = Pick<typeof db, "execute">;

async function lockCompetitorHistory(tx: HistoryExecutor, projectId: string) {
  // Position recomputation reads all linked mentions in the project.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`competitor-history:${projectId}`}))`);
}

function throwCompetitorWriteError(error: unknown, name: string): never {
  const cause = error instanceof DrizzleQueryError ? error.cause : error;
  if (cause instanceof postgres.PostgresError && cause.code === "23505" && cause.constraint_name === "competitors_project_lower_name_uq") {
    throw new CompetitorAdminError(`"${name}" is already a competitor.`);
  }
  throw error;
}

/**
 * Links historical answer facts of untracked brands to a competitor (name/alias match, and
 * citations of its domain) so history shows up immediately after adding a competitor.
 */
async function relinkHistory(tx: HistoryExecutor, projectId: string, competitorId: string, names: string[], domain: string | null) {
  if (!names.length) return;
  await tx.execute(sql`
    update ai_mentions set competitor_id = ${competitorId}
    where project_id = ${projectId} and competitor_id is null and is_own = false and lower(trim(brand_name)) in ${names}`);
  await tx.execute(sql`
    update ai_statements set competitor_id = ${competitorId}
    where project_id = ${projectId} and competitor_id is null and is_own = false and lower(trim(brand_name)) in ${names}`);
  await tx.execute(sql`
    update ai_recommendations set competitor_id = ${competitorId}
    where project_id = ${projectId} and competitor_id is null and is_own = false and lower(trim(brand_name)) in ${names}`);
  await tx.execute(sql`
    update ai_recommendations set opponent_competitor_id = ${competitorId}
    where project_id = ${projectId} and opponent_competitor_id is null and coalesce(opponent_is_own, false) = false
      and lower(trim(coalesce(opponent_name, ''))) in ${names}`);
  await tx.execute(sql`
    update ai_products set competitor_id = ${competitorId}
    where project_id = ${projectId} and competitor_id is null and is_own = false and lower(trim(coalesce(brand_name, ''))) in ${names}`);
  await tx.execute(sql`
    update ai_ads set competitor_id = ${competitorId}
    where project_id = ${projectId} and competitor_id is null and is_own = false
      and (lower(trim(advertiser)) in ${names}${domain ? sql` or advertiser_domain = ${domain}` : sql``})`);
  if (domain) {
    await tx.execute(sql`
      update ai_sources set competitor_id = ${competitorId}, ownership = 'competitor'
      where project_id = ${projectId} and ownership = 'third_party'
        and (domain = ${domain} or domain like ${`%.${domain}`})`);
  }
  await recomputeTrackedPositions(projectId, tx);
}

/** Reverse of relinkHistory: keeps the facts as untracked-brand history. */
async function detachHistory(tx: HistoryExecutor, projectId: string, competitorId: string) {
  await tx.execute(sql`update ai_mentions set competitor_id = null where project_id = ${projectId} and competitor_id = ${competitorId}`);
  await tx.execute(sql`update ai_statements set competitor_id = null where project_id = ${projectId} and competitor_id = ${competitorId}`);
  await tx.execute(sql`update ai_recommendations set competitor_id = null where project_id = ${projectId} and competitor_id = ${competitorId}`);
  await tx.execute(
    sql`update ai_recommendations set opponent_competitor_id = null where project_id = ${projectId} and opponent_competitor_id = ${competitorId}`,
  );
  await tx.execute(sql`update ai_sources set competitor_id = null, ownership = 'third_party' where project_id = ${projectId} and competitor_id = ${competitorId}`);
  await recomputeTrackedPositions(projectId, tx);
}

export async function createCompetitor(projectId: string, input: CompetitorInput) {
  const name = input.name.trim();
  if (!name) throw new Error("Name is required.");
  const domain = cleanDomain(input.domain);
  const aliases = cleanAliases(input.aliases, name);
  return db.transaction(async (tx) => {
    await lockCompetitorHistory(tx, projectId);
    const [row] = await tx
      .insert(competitors)
      .values({ projectId, name, domain, aliases, tracked: input.tracked ?? true, source: input.source ?? "manual" })
      .returning()
      .catch((error: unknown) => throwCompetitorWriteError(error, name));
    if (!row) throw new Error("Could not add competitor.");
    await relinkHistory(tx, projectId, row.id, brandNames({ name, aliases }), domain);
    return row;
  });
}

export async function updateCompetitor(projectId: string, competitorId: string, input: CompetitorInput) {
  const name = input.name.trim();
  if (!name) throw new Error("Name is required.");
  const domain = cleanDomain(input.domain);
  const aliases = cleanAliases(input.aliases, name);
  return db.transaction(async (tx) => {
    await lockCompetitorHistory(tx, projectId);
    const [row] = await tx
      .update(competitors)
      .set({ name, domain, aliases, ...(input.tracked !== undefined ? { tracked: input.tracked } : {}) })
      .where(and(eq(competitors.projectId, projectId), eq(competitors.id, competitorId)))
      .returning()
      .catch((error: unknown) => throwCompetitorWriteError(error, name));
    if (!row) throw new Error("Competitor not found.");
    await relinkHistory(tx, projectId, row.id, brandNames({ name, aliases }), domain);
    return row;
  });
}

export async function setCompetitorTracked(projectId: string, competitorId: string, tracked: boolean) {
  const [row] = await db
    .update(competitors)
    .set({ tracked })
    .where(and(eq(competitors.projectId, projectId), eq(competitors.id, competitorId)))
    .returning();
  if (!row) throw new Error("Competitor not found.");
  return row;
}

export async function removeCompetitor(projectId: string, competitor: string | { name: string }) {
  const match = typeof competitor === "string" ? eq(competitors.id, competitor) : eq(competitors.name, competitor.name);
  return db.transaction(async (tx) => {
    await lockCompetitorHistory(tx, projectId);
    const [row] = await tx
      .select()
      .from(competitors)
      .where(and(eq(competitors.projectId, projectId), match))
      .limit(1)
      .for("update");
    if (!row) throw new CompetitorAdminError("Competitor not found.");
    await detachHistory(tx, projectId, row.id);
    await tx.delete(competitors).where(and(eq(competitors.projectId, projectId), eq(competitors.id, row.id)));
    return row;
  });
}

export async function dismissBrandSuggestion(projectId: string, name: string) {
  const [project] = await db.select().from(projects).where(eq(projects.id, projectId)).limit(1);
  if (!project) throw new Error("Project not found.");
  const list = [...new Set([...dismissedBrands(project), name.trim()])].slice(-200);
  const settings = { ...(project.settings ?? {}) } as Record<string, unknown>;
  const ai = { ...((settings.aiInsights as Record<string, unknown> | undefined) ?? {}), dismissedBrands: list };
  await db.update(projects).set({ settings: { ...settings, aiInsights: ai } }).where(eq(projects.id, projectId));
}
