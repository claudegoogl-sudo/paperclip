import { describe, expect, it } from "vitest";
import {
  LOW_TRUST_REVIEW_PRESET,
  agentPermissionsSchema,
  updateAgentPermissionsSchema,
} from "@paperclipai/shared";
import {
  defaultAgentPermissions,
  normalizeAgentPermissions,
  permissionsImplyLowTrust,
} from "../lib/agent-permissions.js";

describe("agent permissions service", () => {
  it("grants agent-creation authority to new agents by default", () => {
    expect(defaultAgentPermissions({ context: "create" }).canCreateAgents).toBe(true);
    expect(normalizeAgentPermissions(undefined, { context: "create" }).canCreateAgents).toBe(true);
    expect(normalizeAgentPermissions({}, { context: "create" }).canCreateAgents).toBe(true);
    expect(
      normalizeAgentPermissions({ trustPreset: "standard" }, { context: "create" }).canCreateAgents,
    ).toBe(true);
  });

  it("keeps stored rows without an explicit value fail-closed", () => {
    expect(defaultAgentPermissions().canCreateAgents).toBe(false);
    expect(defaultAgentPermissions({ context: "stored" }).canCreateAgents).toBe(false);
    expect(normalizeAgentPermissions(undefined).canCreateAgents).toBe(false);
    expect(normalizeAgentPermissions({}).canCreateAgents).toBe(false);
    expect(normalizeAgentPermissions("malformed").canCreateAgents).toBe(false);
    expect(normalizeAgentPermissions([]).canCreateAgents).toBe(false);
  });

  it("reports a CEO's hiring authority unless the board recorded a denial", () => {
    expect(normalizeAgentPermissions({}, { role: "ceo" }).canCreateAgents).toBe(true);
    expect(normalizeAgentPermissions(undefined, { role: "ceo" }).canCreateAgents).toBe(true);
    expect(normalizeAgentPermissions({ canCreateAgents: false }, { role: "ceo" }).canCreateAgents).toBe(true);
    const denial = { actorType: "user", actorId: "board-user", at: "2026-11-08T00:00:00.000Z" };
    expect(normalizeAgentPermissions({ canCreateAgents: false, ceoHiringDeniedBy: denial }, { role: "ceo" }))
      .toMatchObject({ canCreateAgents: false, ceoHiringDeniedBy: denial });
    expect(normalizeAgentPermissions({ canCreateAgents: true, ceoHiringDeniedBy: denial }, { role: "ceo" })).not.toHaveProperty("ceoHiringDeniedBy");
    expect(normalizeAgentPermissions({ canCreateAgents: false, ceoHiringDeniedBy: { actorType: "forged" } }, { role: "ceo" }).canCreateAgents).toBe(true);
    expect(normalizeAgentPermissions({ trustPreset: LOW_TRUST_REVIEW_PRESET }, { role: "ceo" }).canCreateAgents).toBe(false);
    expect(normalizeAgentPermissions({}, { role: "engineer" }).canCreateAgents).toBe(false);
  });

  it("withholds agent-creation authority from new low-trust agents", () => {
    expect(defaultAgentPermissions({ lowTrust: true, context: "create" }).canCreateAgents).toBe(false);
    expect(
      normalizeAgentPermissions(
        { trustPreset: LOW_TRUST_REVIEW_PRESET },
        { context: "create" },
      ).canCreateAgents,
    ).toBe(false);
    expect(
      normalizeAgentPermissions(
        { authorizationPolicy: { trustPreset: LOW_TRUST_REVIEW_PRESET } },
        { context: "create" },
      ).canCreateAgents,
    ).toBe(false);
    expect(
      normalizeAgentPermissions(
        { authorizationPolicy: { trustBoundary: { mode: LOW_TRUST_REVIEW_PRESET } } },
        { context: "create" },
      ).canCreateAgents,
    ).toBe(false);
  });

  it("detects low-trust markers wherever the trust policy stores them", () => {
    expect(permissionsImplyLowTrust(undefined)).toBe(false);
    expect(permissionsImplyLowTrust({})).toBe(false);
    expect(permissionsImplyLowTrust({ trustPreset: "standard" })).toBe(false);
    expect(permissionsImplyLowTrust({ trustPreset: LOW_TRUST_REVIEW_PRESET })).toBe(true);
    expect(permissionsImplyLowTrust({ reviewPreset: { id: LOW_TRUST_REVIEW_PRESET } })).toBe(true);
    expect(
      permissionsImplyLowTrust({ authorizationPolicy: { trustPreset: LOW_TRUST_REVIEW_PRESET } }),
    ).toBe(true);
    expect(
      permissionsImplyLowTrust({
        authorizationPolicy: { reviewPreset: { id: LOW_TRUST_REVIEW_PRESET } },
      }),
    ).toBe(true);
    expect(
      permissionsImplyLowTrust({
        authorizationPolicy: { trustBoundary: { mode: LOW_TRUST_REVIEW_PRESET } },
      }),
    ).toBe(true);
  });

  it("denies skill creation by default except for skill governance roles", () => {
    expect(defaultAgentPermissions().canCreateSkills).toBe(false);
    expect(defaultAgentPermissions({ lowTrust: true, context: "create" }).canCreateSkills).toBe(false);
    for (const role of ["engineer", "designer", "qa", "general", "pm", "researcher", null]) {
      expect(defaultAgentPermissions({ context: "create", role }).canCreateSkills, String(role)).toBe(false);
    }
    for (const role of ["ceo", "cto", "CTO"]) {
      expect(defaultAgentPermissions({ context: "create", role }).canCreateSkills, role).toBe(true);
    }
    expect(defaultAgentPermissions({ context: "create", role: "cto", lowTrust: true }).canCreateSkills).toBe(false);
  });

  it("applies skillRole to skill creation only, never to a CEO's hiring restriction", () => {
    const denial = { actorType: "user", actorId: "board-user", at: "2026-11-08T00:00:00.000Z" };
    expect(normalizeAgentPermissions({ ceoHiringDeniedBy: denial }, { skillRole: "ceo" })).toMatchObject({
      canCreateAgents: false,
      canCreateSkills: true,
      ceoHiringDeniedBy: denial,
    });
    expect(normalizeAgentPermissions({ canCreateAgents: false }, { context: "create", skillRole: "ceo" }).canCreateAgents).toBe(false);
  });

  it("preserves explicit canCreateAgents overrides in both contexts", () => {
    expect(normalizeAgentPermissions({ canCreateAgents: false }, { context: "create" }).canCreateAgents).toBe(false);
    expect(normalizeAgentPermissions({ canCreateAgents: true }).canCreateAgents).toBe(true);
    expect(
      normalizeAgentPermissions({
        canCreateAgents: true,
        trustPreset: LOW_TRUST_REVIEW_PRESET,
      }).canCreateAgents,
    ).toBe(true);
  });

  it("fails closed on a missing skill creation permission and preserves explicit values", () => {
    expect(normalizeAgentPermissions({}).canCreateSkills).toBe(false);
    expect(normalizeAgentPermissions({}, { role: "engineer" }).canCreateSkills).toBe(false);
    expect(normalizeAgentPermissions({}, { context: "create", role: "engineer" }).canCreateSkills).toBe(false);
    expect(normalizeAgentPermissions(null, { role: "qa" }).canCreateSkills).toBe(false);
    expect(normalizeAgentPermissions({}, { role: "ceo" }).canCreateSkills).toBe(true);
    expect(normalizeAgentPermissions({}, { role: "cto" }).canCreateSkills).toBe(true);
    expect(normalizeAgentPermissions({ canCreateSkills: false }).canCreateSkills).toBe(false);
    expect(normalizeAgentPermissions({ canCreateSkills: false }, { role: "cto" }).canCreateSkills).toBe(false);
    expect(normalizeAgentPermissions({ canCreateSkills: true }).canCreateSkills).toBe(true);
    expect(normalizeAgentPermissions({ canCreateSkills: true }, { role: "engineer" }).canCreateSkills).toBe(true);
  });

  it("leaves omitted canCreateAgents undefined at the schema layer", () => {
    expect(agentPermissionsSchema.parse({}).canCreateAgents).toBeUndefined();
    expect(agentPermissionsSchema.parse({ canCreateAgents: false }).canCreateAgents).toBe(false);
    expect(agentPermissionsSchema.parse({ canCreateAgents: true }).canCreateAgents).toBe(true);
  });

  it("validates skill creation permission without injecting a default-on value", () => {
    expect(agentPermissionsSchema.parse({ canCreateAgents: false }).canCreateSkills).toBeUndefined();
    expect(agentPermissionsSchema.parse({}).canCreateSkills).toBeUndefined();
    expect(agentPermissionsSchema.parse({ canCreateAgents: false, canCreateSkills: false }).canCreateSkills).toBe(false);
    expect(updateAgentPermissionsSchema.parse({
      canCreateAgents: false,
      canAssignTasks: false,
    }).canCreateSkills).toBeUndefined();
    expect(updateAgentPermissionsSchema.parse({
      canCreateAgents: false,
      canCreateSkills: false,
      canAssignTasks: false,
    }).canCreateSkills).toBe(false);
  });
});
