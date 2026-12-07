import { describe, expect, it } from "vitest";
import type { DefinitionBundle } from "../web/src/api";
import { effectiveStatus } from "../web/src/api";

// Only the fields consumed by the status selector are needed for these
// synthetic, side-effect-free deployment/revision counterexamples.
function bundle(): DefinitionBundle {
  return {
    definition: { revision: 2, status: "ready" },
    deployments: [],
    verifications: [],
    conflicts: []
  } as unknown as DefinitionBundle;
}

describe("effective deployment status", () => {
  it("does not promote a prior revision, nor an undone deployment", () => {
    const current = bundle();
    current.deployments.push({ id: "old", revision: 1, status: "deployed", contentHash: "old" } as never);
    current.verifications.push({ revision: 1, status: "pass", verifierVersion: 3, deploymentIds: ["old"] } as never);
    expect(effectiveStatus(current)).toBe("ready");

    current.deployments.push({ id: "current", revision: 2, status: "deployed", contentHash: "hash-a" } as never);
    expect(effectiveStatus(current)).toBe("deployed");
    current.verifications.push({
      revision: 2, status: "pass", verifierVersion: 3,
      deploymentIds: ["current"], deploymentHashes: { current: "hash-a" }
    } as never);
    expect(effectiveStatus(current)).toBe("verified");

    const deployed = current.deployments[1];
    if (!deployed) throw new Error("Missing synthetic deployment");
    deployed.status = "undone";
    expect(effectiveStatus(current)).toBe("ready");
    current.deployments.push({ id: "replacement", revision: 2, status: "deployed", contentHash: "hash-b" } as never);
    expect(effectiveStatus(current)).toBe("deployed");
  });
});
