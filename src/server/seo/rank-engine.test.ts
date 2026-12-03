import { describe, expect, it, vi } from "vitest";

const { selectFrom } = vi.hoisted(() => ({ selectFrom: vi.fn() }));

vi.mock("@/server/db/client", () => ({
  db: {
    select: () => ({ from: selectFrom }),
    update: () => ({ set: () => ({ where: async () => [] }) }),
    insert: () => ({ values: () => ({ onConflictDoNothing: async () => [] }) }),
    execute: async () => [{ n: 1 }],
  },
}));

vi.mock("./dfs", () => ({ dfsLive: vi.fn() }));
vi.mock("./rank-ai", () => ({ rankChecksUseAi: async () => false }));

import { seoRankConfigs, seoRankKeywords, seoRankRuns } from "@/server/db/schema";
import { dfsLive } from "./dfs";
import { executeRankCheck } from "./rank-engine";

describe("executeRankCheck", () => {
  it("gives live Google rank checks 280 seconds to resolve goto URLs and disables 5xx retries", async () => {
    const run = { id: "run_test", configId: "cfg_test", status: "running", phase: "live", trigger: "manual", method: "live", keywordsTotal: 1 };
    const config = { domain: "example.com", locationCode: 2276, languageCode: "de", locationName: null, devices: "desktop", serpDepth: 20 };
    const project = { id: "prj_test", workspaceId: "wsp_test", name: "Test", domain: "example.com", country: "DE", language: "de" };
    selectFrom.mockImplementation((table) => {
      if (table === seoRankRuns) return { where: () => ({ limit: async () => [run] }) };
      if (table === seoRankConfigs) return { innerJoin: () => ({ where: () => ({ limit: async () => [{ config, project }] }) }) };
      if (table === seoRankKeywords) return { where: () => ({ orderBy: async () => [{ id: "kw_test", keyword: "solar" }] }) };
      throw new Error("Unexpected rank-check query");
    });
    vi.mocked(dfsLive).mockResolvedValue({ result: [], cost: 0, statusCode: 40501, statusMessage: "No Search Results." });

    await expect(executeRankCheck(run.id)).resolves.toEqual({ done: true });
    expect(dfsLive).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ projectId: project.id, workspaceId: project.workspaceId }),
      "/v3/serp/google/organic/live/advanced",
      expect.objectContaining({ keyword: "solar", device: "desktop", resolve_goto_urls: true }),
      expect.objectContaining({ timeoutMs: 280_000, retry5xx: false, treatNoResultsAsEmpty: true }),
    );
  });
});
