import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getTableName, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

const state = vi.hoisted(() => ({
  config: {} as Record<string, unknown>,
  data: {} as Record<string, Array<Record<string, unknown>>>,
  prepare: vi.fn(), fetch: vi.fn(), mark: vi.fn(), transaction: vi.fn(),
}));
vi.mock("@/server/db/client", () => ({ db: { transaction: state.transaction } }));
vi.mock("@/server/integrations/store", () => ({
  getIntegration: async () => ({ status: "connected", config: state.config }),
  markIntegrationSync: state.mark,
}));
vi.mock("@/server/analytics/scheduling", () => ({
  integrationTarget: () => "current-target", lockSyncTarget: async () => {},
  SyncTargetChangedError: class extends Error {}, TRAFFIC_RETENTION_DAYS: 486,
}));
vi.mock("@/server/integrations/posthog", () => ({
  getPostHogCredentials: async () => ({ host: "https://eu.posthog.com", projectId: "164136", hostname: "lexfind.at", timeZone: "Europe/Vienna" }),
  ensurePostHogEndpoint: state.prepare, fetchPostHogTraffic: state.fetch,
  PostHogError: class extends Error {},
}));
import { syncTraffic } from "./sync";
import { POSTHOG_REPORT_VERSION } from "./posthog";
import type { JobContext } from "@/server/jobs/types";

const payload = { projectId: "lexfind", provider: "posthog" as const };
const fixtures = ["2026-05-18", "2026-11-03"].map(date => ({
  date, page: "/", country: "AT", source: "chatgpt.com", referrer: "$direct", channel: "Unknown",
  sessions: 2, engagedSessions: 1, convertedSessions: 0, conversions: 0, revenue: 0,
  engagementSeconds: 30, users: 2, pageviews: 3,
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  // Freeze the calendar without replacing the timers used by async code.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-08T12:00:00Z"));
  state.config = { syncedThrough: "2026-11-07", organicChannel: "ok", timeZone: "Europe/Vienna" };
  state.data = { analytics_traffic_rows: [{ date: "2026-05-18", sessions: 1, platform: "chatgpt" }] };
  state.prepare.mockReset().mockResolvedValue({});
  state.fetch.mockReset().mockImplementation(async (_creds, from: string, to: string) => fixtures.filter(r => r.date >= from && r.date <= to));
  state.mark.mockImplementation(async (_project, _provider, outcome) => {
    if (outcome.ok) Object.assign(state.config, outcome.config);
  });
  const dialect = new PgDialect();
  state.transaction.mockImplementation(async run => run({
    execute: async () => {},
    delete: (table: Parameters<typeof getTableName>[0]) => ({ where: async (where: SQL) => {
      const { params } = dialect.sqlToQuery(where);
      const [from, to] = params.slice(-2) as string[];
      const name = getTableName(table);
      state.data[name] = (state.data[name] ?? []).filter(r => String(r.date) < from! || String(r.date) > to!);
    } }),
    insert: (table: Parameters<typeof getTableName>[0]) => ({ values: async (rows: Array<Record<string, unknown>>) => {
      (state.data[getTableName(table)] ??= []).push(...rows);
    } }),
  }));
});
afterEach(() => { vi.useRealTimers(); });

describe("PostHog attribution report repair", () => {
  it("does no report preparation on module import; prepares and repairs existing data in the worker", async () => {
    expect(state.prepare).not.toHaveBeenCalled();
    const result = await syncTraffic(payload);
    expect(state.prepare).toHaveBeenCalledOnce();
    expect(state.fetch.mock.calls[0]?.[1]).toBe("2025-07-10");
    expect(state.data.analytics_traffic_rows).toHaveLength(2);
    expect(state.data.analytics_traffic_rows?.map(r => r.sessions)).toEqual([2, 2]);
    expect(state.config.posthogReportVersion).toBe(POSTHOG_REPORT_VERSION);
    expect(result).toMatchObject({ aiSessions: 4, to: "2026-11-07" });
  });

  it("preserves existing records when report preparation fails and retries the repair", async () => {
    state.prepare.mockRejectedValueOnce(new Error("temporary upstream failure"));
    await expect(syncTraffic(payload)).rejects.toThrow("temporary upstream failure");
    expect(state.transaction).not.toHaveBeenCalled();
    expect(state.config.posthogReportVersion).toBeUndefined();
    expect(state.data.analytics_traffic_rows?.[0]?.sessions).toBe(1);
    await syncTraffic(payload);
    expect(state.data.analytics_traffic_rows).toHaveLength(2);
    expect(state.config.posthogReportVersion).toBe(POSTHOG_REPORT_VERSION);
  });

  it("safely retries a partial repair without duplicates or marking it complete early", async () => {
    let calls = 0;
    state.fetch.mockImplementation(async (_creds, from: string, to: string) => {
      if (++calls === 47) throw new Error("temporary report failure");
      return fixtures.filter(r => r.date >= from && r.date <= to);
    });
    await expect(syncTraffic(payload)).rejects.toThrow("temporary report failure");
    expect(state.data.analytics_traffic_rows?.[0]?.sessions).toBe(2);
    expect(state.config.posthogReportVersion).toBeUndefined();
    await syncTraffic(payload);
    await syncTraffic({ ...payload, full: true });
    expect(state.data.analytics_traffic_rows).toHaveLength(2);
    expect(state.data.analytics_traffic_rows?.reduce((n, r) => n + Number(r.sessions), 0)).toBe(4);
  });

  it("uses incremental windows once the current report has completed", async () => {
    state.config.posthogReportVersion = POSTHOG_REPORT_VERSION;
    await syncTraffic(payload);
    expect(state.fetch).toHaveBeenCalledOnce();
    expect(state.fetch.mock.calls[0]?.slice(1, 3)).toEqual(["2026-11-04", "2026-11-07"]);
  });

  it("does not prepare or replace records for a cancelled job", async () => {
    const ctx = { isCancelled: async () => true } as JobContext;
    expect(await syncTraffic(payload, ctx)).toEqual({ cancelled: true });
    expect(state.prepare).not.toHaveBeenCalled();
    expect(state.transaction).not.toHaveBeenCalled();
    expect(state.config.posthogReportVersion).toBeUndefined();
  });
});
