import { z } from "zod";
import { runHn, hnBinary } from "./runner";

/**
 * The single negotiation point with the Hubnot binary.
 *
 * Capability discovery is parsed and memoized here, and legacy-binary
 * responses are classified here, so family modules consult a structured
 * registry instead of spawning `hn capabilities` repeatedly or matching
 * stderr themselves. The registry is keyed by the resolved binary path; a
 * discovery failure is not memoized so transient process failures retry.
 */

const discovery = z.object({
  capabilities: z.record(
    z.string(),
    z.object({
      version: z.number(),
      reject: z.boolean().optional(),
    }),
  ),
});

export interface CapabilityRequirement {
  /** Required capability version; defaults to 1. */
  version?: number;
  /** A named boolean feature the capability record must carry. */
  feature?: { name: string; value: boolean };
}

export type CapabilityVerdict =
  | { supported: true }
  | { supported: false; reason: "missing" | "version" | "unavailable"; detail?: string };

const registryByBinary = new Map<string, Map<string, { version: number; reject?: boolean }>>();

async function registryFor(repoPath: string): Promise<Map<string, { version: number; reject?: boolean }> | null> {
  const bin = hnBinary();
  const cached = registryByBinary.get(bin);
  if (cached) return cached;
  const result = await runHn(repoPath, ["capabilities", "--json"], 5_000, { localRead: true, maxOutputBytes: 1024 * 1024 });
  if (result.exitCode !== 0 || result.envelope.ok !== true) return null;
  const parsed = discovery.safeParse(result.envelope.data);
  if (!parsed.success) return null;
  const registry = new Map(Object.entries(parsed.data.capabilities).map(([name, cap]) => [name, cap]));
  registryByBinary.set(bin, registry);
  return registry;
}

/** Consult the memoized capability registry for one named capability. */
export async function capability(
  repoPath: string,
  name: string,
  requirement: CapabilityRequirement = {},
): Promise<CapabilityVerdict> {
  const registry = await registryFor(repoPath);
  if (registry === null) {
    return { supported: false, reason: "unavailable", detail: "Hubnot capability discovery failed." };
  }
  const cap = registry.get(name);
  if (!cap) return { supported: false, reason: "missing" };
  const required = requirement.version ?? 1;
  if (cap.version !== required) {
    return { supported: false, reason: "version", detail: `${name} advertises version ${cap.version}` };
  }
  if (requirement.feature && cap[requirement.feature.name as "reject"] !== requirement.feature.value) {
    return { supported: false, reason: "missing", detail: `${name} does not carry ${requirement.feature.name}.` };
  }
  return { supported: true };
}

/**
 * Older binaries announce unknown commands on stderr. The pattern lives here
 * so no family module matches stderr text: family code classifies a failure
 * through this one function.
 */
export function isUnknownCommandFamily(stderr: string, family: string): boolean {
  const escaped = family.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:unknown|unrecognized|unsupported) (?:command|subcommand).*${escaped}`, "i").test(stderr);
}
