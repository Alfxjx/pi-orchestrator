import type { Model, ModelThinkingLevel as ThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionContext, ModelRoute, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { resolveEffort, type OrchestratorConfig } from "./config.js";

export interface RouterDeps {
  getConfig(): OrchestratorConfig;
}

export function createVirtualModelDefinition(deps: RouterDeps) {
  return {
    provider: "orchestrator",
    id: "auto",
    name: "Orchestrator",
    thinkingLevels: ["off"] as const,
    route(request: ModelRouteRequest<unknown>, ctx: ExtensionContext): ModelRoute<unknown> {
      const config = deps.getConfig();
      if (request.reason === "retry" && request.failed) {
        return {
          model: request.failed.model,
          thinkingLevel: request.failed.thinkingLevel ?? "medium",
        };
      }
      if (request.reason === "direct") {
        const flash = requireModel(ctx, config.flash);
        return { model: flash, thinkingLevel: resolveEffort(flash, config.flash.effort) };
      }
      const planner = requireModel(ctx, config.planner);
      return { model: planner, thinkingLevel: resolveEffort(planner, config.planner.effort) };
    },
  };
}

function requireModel(ctx: ExtensionContext, role: { provider: string; model: string }): Model<any> {
  const model = ctx.modelRegistry.find(role.provider, role.model);
  if (!model) throw new Error(`Orchestrator model not found: ${role.provider}/${role.model}`);
  if (!ctx.modelRegistry.hasConfiguredAuth(model)) {
    throw new Error(`Orchestrator model is not authenticated: ${role.provider}/${role.model}`);
  }
  return model;
}

export function resolveFlashModel(ctx: ExtensionContext, config: OrchestratorConfig): { model: Model<any>; effort: ThinkingLevel } {
  const role = config.flash;
  const model = requireModel(ctx, role);
  return { model, effort: resolveEffort(model, role.effort) };
}
