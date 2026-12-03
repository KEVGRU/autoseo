import { beforeEach, describe, expect, it, vi } from "vitest";
import { CompetitorAdminError, createCompetitor, removeCompetitor } from "@/server/ai/insights/competitor-admin";
import { getApiProject, type ApiProject } from "@/server/api/auth";
import { ApiError } from "@/server/api/errors";
import { logAudit } from "@/server/audit";
import { handleMcpBody, type JsonRpcResponse } from "../server";
import type { McpToolContext } from "../types";

vi.mock("@/server/ai/insights/competitor-admin", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/ai/insights/competitor-admin")>(),
  createCompetitor: vi.fn(),
  removeCompetitor: vi.fn(),
}));

vi.mock("@/server/api/auth", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/api/auth")>(),
  getApiProject: vi.fn(),
}));

vi.mock("@/server/audit", () => ({ logAudit: vi.fn() }));

const projectId = "prj_test";
const acme = { id: "cmp_acme", name: "Acme" } as Awaited<ReturnType<typeof createCompetitor>>;
const beta = { id: "cmp_beta", name: "Beta" } as Awaited<ReturnType<typeof createCompetitor>>;
const ctx: McpToolContext = {
  requestId: "test",
  baseUrl: "http://localhost:3000",
  principal: {
    credentialId: "key_test",
    kind: "api",
    name: "Test",
    clientId: null,
    user: { id: "usr_test", email: "test@example.com", name: null },
    workspace: { id: "wsp_test", name: "Test", slug: "test" },
    roleKey: "member",
    permissions: new Set(),
    workspacePermissions: new Set(),
    scopes: new Set(["write"]),
    restrictedProjectIds: null,
    allProjectsRole: false,
    rateKey: "key:test",
  },
};

function competitorAudit(row: { id: string; name: string }) {
  return {
    actor: ctx.principal.user,
    targetType: "competitor",
    targetId: row.id,
    projectId,
    workspaceId: ctx.principal.workspace.id,
    meta: { name: row.name, via: "mcp" },
  };
}

async function call(name: string, args: Record<string, unknown>) {
  const message = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { projectId, ...args } } };
  const { body } = await handleMcpBody(JSON.stringify(message), ctx, "AutoSEO");
  return (body as JsonRpcResponse).result as {
    isError: boolean;
    content: { text: string }[];
    structuredContent: Record<string, unknown>;
  };
}

describe("AI competitor write tools", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getApiProject).mockResolvedValue({ id: projectId, workspaceId: ctx.principal.workspace.id } as ApiProject);
    vi.mocked(logAudit).mockResolvedValue(undefined);
  });

  it.each([
    { name: "add_ai_competitors", args: { competitors: [{ name: "Acme" }] } },
    { name: "remove_ai_competitors", args: { names: ["Acme"] } },
  ])("requires prompts.manage in the target project for $name", async ({ name, args }) => {
    vi.mocked(getApiProject).mockRejectedValue(new ApiError("forbidden", "Project permission denied."));
    const res = await call(name, args);
    expect(getApiProject).toHaveBeenCalledWith(expect.objectContaining({ requiredPermission: "prompts.manage" }), projectId);
    expect(res).toMatchObject({ isError: true, content: [{ text: "Error: Project permission denied." }] });
    expect(createCompetitor).not.toHaveBeenCalled();
    expect(removeCompetitor).not.toHaveBeenCalled();
    expect(logAudit).not.toHaveBeenCalled();
  });

  it.each([
    { name: "add_ai_competitors", args: { competitors: [] }, path: "competitors" },
    { name: "add_ai_competitors", args: { competitors: [{ domain: "acme.com" }] }, path: "competitors.0.name" },
    { name: "add_ai_competitors", args: { competitors: [{ name: " " }] }, path: "competitors.0.name" },
    { name: "add_ai_competitors", args: { competitors: [{ name: "Acme", domain: 123 }] }, path: "competitors.0.domain" },
    { name: "add_ai_competitors", args: { competitors: [{ name: "Acme", aliases: Array(21).fill("Alias") }] }, path: "competitors.0.aliases" },
    { name: "remove_ai_competitors", args: {}, path: "input" },
    { name: "remove_ai_competitors", args: { competitorIds: ["!"] }, path: "competitorIds.0" },
    { name: "remove_ai_competitors", args: { names: ["  "] }, path: "names.0" },
  ])("validates $path for $name before project lookup", async ({ name, args, path }) => {
    const res = await call(name, args);
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain(`Invalid arguments: ${path}:`);
    expect(getApiProject).not.toHaveBeenCalled();
    expect(createCompetitor).not.toHaveBeenCalled();
    expect(removeCompetitor).not.toHaveBeenCalled();
  });

  it("creates manual competitors on My List by default and preserves an explicit false", async () => {
    vi.mocked(createCompetitor).mockResolvedValueOnce(acme).mockResolvedValueOnce(beta);
    const res = await call("add_ai_competitors", {
      competitors: [{ name: " Acme ", domain: " acme.com ", aliases: [" Acme Inc "] }, { name: "Beta", tracked: false }],
    });
    expect(createCompetitor).toHaveBeenNthCalledWith(1, projectId, {
      name: "Acme", domain: "acme.com", aliases: ["Acme Inc"], source: "manual", tracked: true,
    });
    expect(createCompetitor).toHaveBeenNthCalledWith(2, projectId, { name: "Beta", source: "manual", tracked: false });
    expect(res.isError).toBe(false);
    expect(res.structuredContent).toEqual({ projectId, created: [acme, beta], errors: [] });
    expect(vi.mocked(logAudit).mock.calls).toEqual([
      ["competitor.created", competitorAudit(acme)],
      ["competitor.created", competitorAudit(beta)],
    ]);
  });

  it("reports duplicate names and invalid domains while returning successful additions", async () => {
    const duplicate = '"Acme" is already a competitor.';
    const invalidDomain = "Please enter a valid domain, e.g. example.com";
    vi.mocked(createCompetitor)
      .mockRejectedValueOnce(new CompetitorAdminError(duplicate))
      .mockRejectedValueOnce(new CompetitorAdminError(invalidDomain))
      .mockResolvedValueOnce(beta);
    const res = await call("add_ai_competitors", { competitors: [{ name: "Acme" }, { name: "Gamma", domain: "invalid" }, { name: "Beta" }] });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain(duplicate);
    expect(res.structuredContent).toEqual({
      projectId,
      created: [beta],
      errors: [{ name: "Acme", message: duplicate }, { name: "Gamma", message: invalidDomain }],
    });
  });

  it("returns confirmed additions and stops on an unexpected error", async () => {
    vi.mocked(createCompetitor).mockResolvedValueOnce(acme).mockRejectedValueOnce(new Error("internal DB detail"));
    const res = await call("add_ai_competitors", { competitors: [{ name: "Acme" }, { name: "Beta" }, { name: "Gamma" }] });
    expect(createCompetitor).toHaveBeenCalledTimes(2);
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain("Added 1 AI visibility competitor(s).");
    expect(res.content[0]!.text).toContain("Item 2 (Beta)");
    expect(res.structuredContent).toEqual({
      projectId,
      created: [acme],
      errors: [{ name: "Beta", index: 1, message: "An unexpected error stopped the batch here. Remaining items were skipped." }],
    });
    expect(vi.mocked(logAudit).mock.calls).toEqual([["competitor.created", competitorAudit(acme)]]);
    expect(JSON.stringify(res)).not.toContain("internal DB detail");
  });

  it("removes by both ID and exact name, deduplicating matches and reporting missing competitors", async () => {
    vi.mocked(removeCompetitor).mockResolvedValueOnce(acme).mockResolvedValueOnce(beta)
      .mockRejectedValueOnce(new CompetitorAdminError("Competitor not found."));
    const res = await call("remove_ai_competitors", { competitorIds: [acme.id, acme.id], names: ["Acme", "Beta", "beta"] });
    expect(vi.mocked(removeCompetitor).mock.calls).toEqual([[projectId, acme.id], [projectId, { name: "Beta" }], [projectId, { name: "beta" }]]);
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toEqual({ projectId, removed: [acme, beta], errors: [{ name: "beta", message: "Competitor not found." }] });
    expect(vi.mocked(logAudit).mock.calls).toEqual([
      ["competitor.removed", competitorAudit(acme)],
      ["competitor.removed", competitorAudit(beta)],
    ]);
  });

  it("returns confirmed removals and stops on an unexpected error", async () => {
    vi.mocked(removeCompetitor).mockResolvedValueOnce(acme).mockRejectedValueOnce(new Error("internal DB detail"));
    const res = await call("remove_ai_competitors", { competitorIds: [acme.id, beta.id], names: ["Gamma"] });
    expect(removeCompetitor).toHaveBeenCalledTimes(2);
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain("Removed 1 AI visibility competitor(s).");
    expect(res.structuredContent).toEqual({
      projectId,
      removed: [acme],
      errors: [{ id: beta.id, message: "An unexpected error stopped the batch here. Remaining items were skipped." }],
    });
    expect(vi.mocked(logAudit).mock.calls).toEqual([["competitor.removed", competitorAudit(acme)]]);
    expect(JSON.stringify(res)).not.toContain("internal DB detail");
  });
});
