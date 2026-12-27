import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getPoolEntries, parsePoolModelKey, type OrchestratorConfig, type RoleModelConfig } from "./config.js";

export interface PoolSlot extends RoleModelConfig {
  label: string;
}

export type ResolvedPoolSlot = PoolSlot;

export class ExecutorPoolScheduler {
  private cursors = new Map<string, number>();

  resolvePool(ctx: ExtensionContext, config: OrchestratorConfig, profile = "default"): { name: string; slots: ResolvedPoolSlot[] } {
    const effectiveProfile = profile || "default";
    const { entries, effortFallback } = getPoolEntries(config, effectiveProfile);
    const slots: ResolvedPoolSlot[] = [];
    for (const entry of entries) {
      const parsed = parsePoolModelKey(entry, effortFallback);
      if (!parsed) continue;
      const model = ctx.modelRegistry.find(parsed.provider, parsed.model);
      if (!model || !ctx.modelRegistry.hasConfiguredAuth(model)) continue;
      slots.push({ ...parsed, label: `${parsed.provider}/${parsed.model}` });
    }
    if (!slots.length) {
      throw new Error(
        `Executor 模型池 "${effectiveProfile}" 中没有可用且已认证的模型（配置：${entries.join(", ")}）。请用 /orch pool <profile> <provider/id...> 重新配置。`,
      );
    }
    return { name: effectiveProfile, slots };
  }

  nextStartIndex(profile: string, size: number): number {
    const current = this.cursors.get(profile) ?? 0;
    this.cursors.set(profile, (current + 1) % Math.max(size, 1));
    return current % size;
  }

  describePools(ctx: ExtensionContext, config: OrchestratorConfig): string {
    const names = new Set(["default", ...Object.keys(config.pools ?? {})]);
    const lines: string[] = [];
    for (const name of names) {
      try {
        const { slots } = this.resolvePool(ctx, config, name);
        lines.push(`${name}: ${slots.map((slot) => `${slot.label}:${slot.effort}`).join(", ")}`);
      } catch (error) {
        lines.push(`${name}: （未配置有效模型）`);
      }
    }
    return lines.join("\n");
  }
}
