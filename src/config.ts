import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelThinkingLevel as ThinkingLevel } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export interface RoleModelConfig {
  provider: string;
  model: string;
  effort: ThinkingLevel;
}

export interface OrchestratorConfig {
  planner: RoleModelConfig;
  flash: RoleModelConfig;
  pools?: Record<string, string[]>;
}

const LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export function getConfiguredPools(config: OrchestratorConfig): Record<string, string[]> {
  const pools: Record<string, string[]> = {};
  if (config.pools && typeof config.pools === "object") {
    for (const [name, list] of Object.entries(config.pools)) {
      if (Array.isArray(list) && list.every((item) => typeof item === "string")) pools[name] = list;
    }
  }
  return pools;
}

export function getPoolEntries(config: OrchestratorConfig, profile = "default"): { entries: string[]; effortFallback: ThinkingLevel } {
  const pools = getConfiguredPools(config);
  const preferred = pools[profile]?.length ? pools[profile] : undefined;
  const fallback = pools.default?.length ? pools.default : undefined;
  const entries = preferred ?? fallback;
  if (entries?.length) return { entries: [...entries], effortFallback: config.flash.effort };
  return {
    entries: [`${config.flash.provider}/${config.flash.model}`],
    effortFallback: config.flash.effort,
  };
}

export function parsePoolModelKey(entry: string, effortFallback: ThinkingLevel): RoleModelConfig | undefined {
  let effort = effortFallback;
  let modelRef = entry.trim();
  const colon = modelRef.lastIndexOf(":");
  if (colon > 0) {
    const suffix = modelRef.slice(colon + 1);
    if (isThinkingLevel(suffix)) {
      effort = suffix;
      modelRef = modelRef.slice(0, colon);
    }
  }
  const slash = modelRef.indexOf("/");
  if (slash <= 0 || slash === modelRef.length - 1) return undefined;
  return {
    provider: modelRef.slice(0, slash),
    model: modelRef.slice(slash + 1),
    effort,
  };
}

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && (LEVELS as string[]).includes(value);
}

export function supportedEfforts(model: {
  reasoning: boolean;
  thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
}): ThinkingLevel[] {
  if (!model.reasoning) return ["off"];
  return LEVELS.filter((level) => model.thinkingLevelMap?.[level] !== null);
}

export function resolveEffort(
  model: Parameters<typeof supportedEfforts>[0],
  preferred: ThinkingLevel,
): ThinkingLevel {
  const supported = supportedEfforts(model);
  if (supported.includes(preferred)) return preferred;
  for (const candidate of ["high", "medium", "low", "minimal", "off"] as ThinkingLevel[]) {
    if (supported.includes(candidate)) return candidate;
  }
  return supported[0] ?? "off";
}

function isRoleConfig(value: unknown): value is RoleModelConfig {
  if (!value || typeof value !== "object") return false;
  const role = value as Partial<RoleModelConfig>;
  return typeof role.provider === "string" && typeof role.model === "string" && isThinkingLevel(role.effort);
}

export function loadConfig(): OrchestratorConfig | undefined {
  const path = join(getAgentDir(), "orchestrator.json");
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<OrchestratorConfig>;
    if (isRoleConfig(parsed.planner) && isRoleConfig(parsed.flash)) {
      const pools = getConfiguredPools(parsed as OrchestratorConfig);
      return {
        planner: parsed.planner,
        flash: parsed.flash,
        ...(Object.keys(pools).length ? { pools } : {}),
      };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function saveConfig(config: OrchestratorConfig): void {
  writeFileSync(join(getAgentDir(), "orchestrator.json"), `${JSON.stringify(config, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

export function modelKey(config: RoleModelConfig): string {
  return `${config.provider}/${config.model}`;
}

export function parseModelKey(value: string): { provider: string; model: string } | undefined {
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) return undefined;
  return { provider: value.slice(0, slash), model: value.slice(slash + 1) };
}
