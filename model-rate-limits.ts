/**
 * Model Rate-Limit Switching Extension
 *
 * Automatically swaps models when rate limits are hit (HTTP 429), based on a
 * tiered preference order. Tracks requests-per-minute and requests-per-day per
 * model and falls back to the next available model in the tier chain.
 *
 * Config files (merged, project takes precedence):
 *   ~/.pi/model-rate-limits.json   (global)
 *   <cwd>/.pi/model-rate-limits.json  (project-local)
 *
 * Usage:
 *   /mrl status        Show rate-limit status for all models
 *   /mrl reset         Reset all counters and cooldowns
 *   /mrl list          List tiers and configured models
 *   /mrl swap          Manually advance to the next model
 *   /mrl cooldown      Show current cooldown status
 *   /mrl help          Show help
 *
 * When a 429 is detected, the extension swaps to the next model in the
 * preference chain and notifies the user.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, Model, Api } from "@earendil-works/pi-ai";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface Tier {
  name: string;
  models: string[]; // "provider/model-id" strings
}

interface RateLimits {
  requestsPerMinute?: number;
  requestsPerDay?: number;
}

interface ModelOverrides {
  [key: string]: RateLimits;
}

interface AppConfig {
  tiers: Tier[];
  defaultRateLimits?: RateLimits;
  modelOverrides?: ModelOverrides;
}

interface ModelCounters {
  minuteRequests: number[]; // timestamps
  dayCount: number;
  dayKey: string;
}

interface CooldownInfo {
  expiresAt: number; // ms epoch
  durationMs: number;
  consecutiveHits: number;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

interface MrlState {
  counters: Map<string, ModelCounters>;
  cooldowns: Map<string, CooldownInfo>;
  /** provider/model key of currently active model */
  activeModelKey: string | null;
  /** Whether a swap is in progress (prevents cascading swaps) */
  swapping: boolean;
  /** Number of recent swap attempts (for reset logic) */
  swapAttempts: number;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mkKey(provider: string, id: string): string {
  return `${provider}/${id}`;
}

function dayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function cleanMinute(ts: number[]): number[] {
  const cutoff = Date.now() - 60_000;
  return ts.filter((t) => t > cutoff);
}

function cooldownDuration(hits: number): number {
  const ms = Math.min(Math.pow(3, Math.max(hits, 1)) * 5_000, 60_000);
  return ms;
}

function nowMs(): number {
  return Date.now();
}

// ---------------------------------------------------------------------------
// Config Loading
// ---------------------------------------------------------------------------

function loadOne(path: string): AppConfig | null {
  if (!existsSync(path)) return null;
  try {
    const raw = readFileSync(path, "utf-8");
    const cfg = JSON.parse(raw) as unknown as AppConfig;
    return {
      tiers: cfg.tiers ?? [],
      defaultRateLimits: cfg.defaultRateLimits,
      modelOverrides: cfg.modelOverrides,
    };
  } catch (e: unknown) {
    console.error(`[mrl] Failed to load ${path}: ${e instanceof Error ? e.message : e}`);
    return null;
  }
}

function loadConfig(cwd: string): AppConfig {
  const globalPath = join(process.env.HOME ?? "", ".pi", "model-rate-limits.json");
  const projectPath = join(cwd, ".pi", "model-rate-limits.json");

  const global = loadOne(globalPath);
  const project = loadOne(projectPath);

  // Project tiers go first (higher priority in fallback chain)
  // Then global tiers. Overrides are merged (project wins).
  return {
    tiers: [
      ...(project?.tiers ?? []),
      ...(global?.tiers ?? []),
    ],
    defaultRateLimits: {
      ...global?.defaultRateLimits,
      ...project?.defaultRateLimits,
    },
    modelOverrides: {
      ...global?.modelOverrides,
      ...project?.modelOverrides,
    },
  };
}

function limitsFor(cfg: AppConfig, key: string): Required<RateLimits> {
  const override = cfg.modelOverrides?.[key];
  const def = cfg.defaultRateLimits ?? {};
  return {
    requestsPerMinute: override?.requestsPerMinute ?? def.requestsPerMinute ?? Infinity,
    requestsPerDay: override?.requestsPerDay ?? def.requestsPerDay ?? Infinity,
  };
}

// ---------------------------------------------------------------------------
// Model Registry Helpers
// ---------------------------------------------------------------------------

function findModel(ctx: ExtensionContext, provider: string, id: string): Model<Api> | undefined {
  return ctx.modelRegistry.find(provider, id);
}

// ---------------------------------------------------------------------------
// Model Selection Logic
// ---------------------------------------------------------------------------

/**
 * Find the next available model, skipping rate-limited / cooled-down ones.
 */
function pickNext(
  ctx: ExtensionContext,
  cfg: AppConfig,
  st: MrlState,
  currentKey: string
): { provider: string; id: string } | null {
  const now = nowMs();

  for (const tier of cfg.tiers) {
    for (const spec of tier.models) {
      const slash = spec.indexOf("/");
      if (slash === -1) continue;
      const provider = spec.slice(0, slash);
      const id = spec.slice(slash + 1);
      const key = mkKey(provider, id);

      if (key === currentKey) continue;

      // Check cooldown
      const cd = st.cooldowns.get(key);
      if (cd && cd.expiresAt > now) continue;

      // Check rate limits
      const lim = limitsFor(cfg, key);
      const cnt = st.counters.get(key);
      if (cnt) {
        const minCount = cleanMinute(cnt.minuteRequests).length;
        if (minCount >= lim.requestsPerMinute) continue;
        if (cnt.dayCount >= lim.requestsPerDay) continue;
      }

      // Verify model actually exists in registry
      if (!findModel(ctx, provider, id)) continue;

      return { provider, id };
    }
  }

  return null;
}

async function swapTo(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  cfg: AppConfig,
  st: MrlState,
  currentKey: string
): Promise<boolean> {
  if (st.swapping) return false;
  st.swapping = true;

  const next = pickNext(ctx, cfg, st, currentKey);

  if (next) {
    // Penalize the limited model
    const hits = (st.cooldowns.get(currentKey)?.consecutiveHits ?? 0) + 1;
    const dur = cooldownDuration(hits);
    st.cooldowns.set(currentKey, {
      expiresAt: nowMs() + dur,
      durationMs: dur,
      consecutiveHits: hits,
    });

    // Activate the new model
    const model = findModel(ctx, next.provider, next.id);
    if (model) {
      await pi.setModel(model);
      st.activeModelKey = mkKey(next.provider, next.id);
      st.swapAttempts++;
      st.swapping = false;

      ctx.ui.notify(
        `[mrl] Swapped → ${st.activeModelKey}  (rate-limited ${currentKey})`,
        "warning"
      );
      return true;
    }
  }

  // No fallback — heavy cooldown on the current model
  const hits = (st.cooldowns.get(currentKey)?.consecutiveHits ?? 0) + 3;
  st.cooldowns.set(currentKey, {
    expiresAt: nowMs() + cooldownDuration(hits),
    durationMs: cooldownDuration(hits),
    consecutiveHits: hits,
  });

  ctx.ui.notify("[mrl] No fallback model available — all rate-limited", "error");
  st.swapping = false;
  return false;
}

// ---------------------------------------------------------------------------
// Cooldown / counter maintenance
// ---------------------------------------------------------------------------

function ensureCounters(st: MrlState, key: string) {
  if (!st.counters.has(key)) {
    st.counters.set(key, { minuteRequests: [], dayCount: 0, dayKey: dayKey() });
  }
}

function refreshDayCounters(st: MrlState) {
  const dk = dayKey();
  for (const [, c] of st.counters) {
    if (c.dayKey !== dk) {
      c.dayCount = 0;
      c.dayKey = dk;
    }
  }
}

/**
 * Check if the active model's cooldown expired and try to restore it.
 */
function tryRestore(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  cfg: AppConfig,
  st: MrlState
): boolean {
  if (!st.activeModelKey) return false;

  const cd = st.cooldowns.get(st.activeModelKey);
  if (!cd || cd.expiresAt <= nowMs()) {
    // Cooldown expired — try to find a better model
    const next = pickNext(ctx, cfg, st, st.activeModelKey);
    if (next) {
      const model = findModel(ctx, next.provider, next.id);
      if (model) {
        pi.setModel(model);
        st.activeModelKey = mkKey(next.provider, next.id);
        ctx.ui.notify(
          `[mrl] Cooldown expired, restored → ${st.activeModelKey}`,
          "info"
        );
        return true;
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Widget Rendering
// ---------------------------------------------------------------------------

function renderWidget(ctx: ExtensionContext, cfg: AppConfig, st: MrlState): string[] {
  const t = ctx.ui.theme;
  const lines: string[] = [];
  lines.push(t.fg("accent", "📊 Rate Limits"));

  if (!st.activeModelKey) {
    lines.push(t.fg("dim", "  No active model"));
    return lines;
  }

  lines.push(t.fg("success", `  ● ${st.activeModelKey}`));

  const cnt = st.counters.get(st.activeModelKey);
  if (cnt) {
    const mc = cleanMinute(cnt.minuteRequests).length;
    const lim = limitsFor(cfg, st.activeModelKey);
    lines.push(
      t.fg("dim", `  ${mc}/${lim.requestsPerMinute < Infinity ? lim.requestsPerMinute : "∞"} req/min`)
    );
  }

  const cd = st.cooldowns.get(st.activeModelKey);
  if (cd && cd.expiresAt > nowMs()) {
    const remaining = Math.ceil((cd.expiresAt - nowMs()) / 1000);
    lines.push(t.fg("warning", `  ⏳ cooldown: ${remaining}s`));
  }

  return lines;
}

// ---------------------------------------------------------------------------
// Command Handlers
// ---------------------------------------------------------------------------

function cmdStatus(ctx: ExtensionContext, cfg: AppConfig, st: MrlState) {
  const t = ctx.ui.theme;
  const now = nowMs();
  const lines: string[] = [t.fg("accent", "=== Model Rate-Limit Status ===")];

  if (st.activeModelKey) {
    lines.push(t.fg("success", `Active: ${st.activeModelKey}`));
  }

  for (const tier of cfg.tiers) {
    lines.push("");
    lines.push(t.fg("accent", `Tier: ${tier.name}`));

    for (const spec of tier.models) {
      const slash = spec.indexOf("/");
      if (slash === -1) continue;
      const provider = spec.slice(0, slash);
      const id = spec.slice(slash + 1);
      const key = mkKey(provider, id);

      const cnt = st.counters.get(key);
      const cd = st.cooldowns.get(key);
      const lim = limitsFor(cfg, key);

      let prefix = "  ○";
      if (key === st.activeModelKey) prefix = t.fg("success", "  ● ACTIVE");
      if (cd && cd.expiresAt > now) {
        const rem = Math.ceil((cd.expiresAt - now) / 1000);
        prefix = t.fg("warning", `  ⏳ ${rem}s`);
      }

      const mc = cnt ? cleanMinute(cnt.minuteRequests).length : 0;
      const dc = cnt ? cnt.dayCount : 0;
      lines.push(
        `${prefix} ${spec}  — ${mc}/${lim.requestsPerMinute < Infinity ? lim.requestsPerMinute : "∞"} min, ${dc}/${lim.requestsPerDay < Infinity ? lim.requestsPerDay : "∞"} day`
      );
    }
  }

  ctx.ui.notify(lines.join("\n"), "info");
}

function cmdReset(ctx: ExtensionContext) {
  // Handled via closure below
}

function cmdList(ctx: ExtensionContext, cfg: AppConfig) {
  const t = ctx.ui.theme;
  const lines: string[] = [t.fg("accent", "=== Model Tiers ===")];

  if (cfg.tiers.length === 0) {
    lines.push(t.fg("warning", "  No tiers configured."));
    lines.push(t.fg("dim", '  Add ~/.pi/model-rate-limits.json or .pi/model-rate-limits.json'));
    ctx.ui.notify(lines.join("\n"), "info");
    return;
  }

  for (let i = 0; i < cfg.tiers.length; i++) {
    const tier = cfg.tiers[i];
    lines.push(t.fg("accent", `  Tier ${i + 1}: ${tier.name}`));
    lines.push(t.fg("dim", `    ${tier.models.join(", ")}`));
  }

  if (cfg.modelOverrides && Object.keys(cfg.modelOverrides).length > 0) {
    lines.push("");
    lines.push(t.fg("accent", "=== Model Overrides ==="));
    for (const [key, lim] of Object.entries(cfg.modelOverrides)) {
      const parts: string[] = [];
      if (lim.requestsPerMinute) parts.push(`${lim.requestsPerMinute}/min`);
      if (lim.requestsPerDay) parts.push(`${lim.requestsPerDay}/day`);
      lines.push(t.fg("dim", `  ${key}: ${parts.join(", ") || "defaults"}`));
    }
  }

  ctx.ui.notify(lines.join("\n"), "info");
}

function cmdSwap(pi: ExtensionAPI, ctx: ExtensionContext, cfg: AppConfig, st: MrlState) {
  if (!st.activeModelKey) {
    ctx.ui.notify("[mrl] No active model to swap from.", "warning");
    return;
  }
  swapTo(pi, ctx, cfg, st, st.activeModelKey).then((done) => {
    if (done) {
      ctx.ui.setWidget("mrl", renderWidget(ctx, cfg, st));
    } else {
      ctx.ui.notify("[mrl] No available model to swap to.", "warning");
    }
  });
}

function cmdCooldown(ctx: ExtensionContext, st: MrlState) {
  const t = ctx.ui.theme;
  const now = nowMs();
  const lines: string[] = [t.fg("accent", "=== Cooldowns ===")];

  const active = Array.from(st.cooldowns.entries()).filter(([, cd]) => cd.expiresAt > now);

  if (active.length === 0) {
    lines.push(t.fg("dim", "  No active cooldowns."));
  } else {
    for (const [key, cd] of active) {
      const remaining = Math.ceil((cd.expiresAt - now) / 1000);
      lines.push(t.fg("warning", `  ${key}: ${remaining}s remaining (hit x${cd.consecutiveHits})`));
    }
  }

  ctx.ui.notify(lines.join("\n"), "info");
}

function cmdHelp(ctx: ExtensionContext) {
  const t = ctx.ui.theme;
  const lines = [
    t.fg("accent", "=== Model Rate-Limit Commands ==="),
    "",
    t.fg("dim", "/mrl status        — Show rate-limit status for all models"),
    t.fg("dim", "/mrl reset         — Reset all counters and cooldowns"),
    t.fg("dim", "/mrl list          — List tiers and overrides"),
    t.fg("dim", "/mrl swap          — Manually swap to the next model"),
    t.fg("dim", "/mrl cooldown      — Show cooldown status"),
    t.fg("dim", "/mrl help          — Show this help"),
    "",
    t.fg("dim", "When a 429 is detected, the extension automatically swaps to the"),
    "next available model in the tier chain.",
  ];
  ctx.ui.notify(lines.join("\n"), "info");
}

// ---------------------------------------------------------------------------
// Extension Entry Point
// ---------------------------------------------------------------------------

export default function modelRateLimitsExtension(pi: ExtensionAPI) {
  let cfg: AppConfig = { tiers: [] };
  const st: MrlState = {
    counters: new Map(),
    cooldowns: new Map(),
    activeModelKey: null,
    swapping: false,
    swapAttempts: 0,
  };

  // ------------------------------------------------------------------------
  // session_start — load config, track active model
  // ------------------------------------------------------------------------
  pi.on("session_start", async (_event, ctx) => {
    cfg = loadConfig(ctx.cwd);

    if (ctx.model) {
      st.activeModelKey = mkKey(ctx.model.provider, ctx.model.id);
      ensureCounters(st, st.activeModelKey);
    }

    const nOverrides = Object.keys(cfg.modelOverrides ?? {}).length;
    ctx.ui.notify(
      `[mrl] Loaded ${cfg.tiers.length} tier(s), ${nOverrides} override(s)`,
      "info"
    );

    ctx.ui.setWidget("mrl", renderWidget(ctx, cfg, st));
  });

  // ------------------------------------------------------------------------
  // session_shutdown — cleanup
  // ------------------------------------------------------------------------
  pi.on("session_shutdown", async (_event, ctx) => {
    st.counters.clear();
    st.cooldowns.clear();
    st.activeModelKey = null;
    ctx.ui.setWidget("mrl", undefined);
  });

  // ------------------------------------------------------------------------
  // model_select — track active model, clear cooldown on old model
  // ------------------------------------------------------------------------
  pi.on("model_select", async (event, ctx) => {
    const newKey = mkKey(event.model.provider, event.model.id);
    const oldKey = event.previousModel
      ? mkKey(event.previousModel.provider, event.previousModel.id)
      : null;

    if (oldKey) {
      st.cooldowns.delete(oldKey);
    }

    st.activeModelKey = newKey;
    ensureCounters(st, newKey);
    ctx.ui.setWidget("mrl", renderWidget(ctx, cfg, st));
  });

  // ------------------------------------------------------------------------
  // after_provider_response — detect 429
  // The model used is the currently active model (tracked via model_select
  // and session_start). When a 429 arrives, we attribute it to the active
  // model and attempt a swap.
  // ------------------------------------------------------------------------
  pi.on("after_provider_response", async (event, ctx) => {
    if (event.status !== 429) return;
    if (st.swapping) return;
    if (!st.activeModelKey || !ctx.model) return;

    const key = st.activeModelKey;

    // Record the request
    ensureCounters(st, key);
    const cnt = st.counters.get(key)!;
    cnt.minuteRequests.push(nowMs());
    cnt.minuteRequests = cleanMinute(cnt.minuteRequests);
    cnt.dayKey = dayKey();

    ctx.ui.notify(
      `[mrl] 429 from ${key} — swapping...`,
      "warning"
    );

    await swapTo(pi, ctx, cfg, st, key);
  });

  // ------------------------------------------------------------------------
  // turn_start — refresh day counters, try to restore from cooldown
  // ------------------------------------------------------------------------
  pi.on("turn_start", async (_event, ctx) => {
    refreshDayCounters(st);
    tryRestore(pi, ctx, cfg, st);
    ctx.ui.setWidget("mrl", renderWidget(ctx, cfg, st));
  });

  // ------------------------------------------------------------------------
  // /mrl command
  // ------------------------------------------------------------------------
  pi.registerCommand("mrl", {
    description: "Model rate-limit management (status, reset, swap, cooldown)",
    handler: async (args, ctx) => {
      const trimmed = (args ?? "").trim().toLowerCase();

      switch (trimmed) {
        case "status":
          cmdStatus(ctx, cfg, st);
          break;
        case "reset":
          st.counters.clear();
          st.cooldowns.clear();
          ctx.ui.notify("[mrl] All counters and cooldowns reset.", "info");
          break;
        case "list":
          cmdList(ctx, cfg);
          break;
        case "swap":
          cmdSwap(pi, ctx, cfg, st);
          break;
        case "cooldown":
        case "cd":
          cmdCooldown(ctx, st);
          break;
        case "help":
        case "h":
        case "":
          cmdHelp(ctx);
          break;
        default:
          cmdHelp(ctx);
      }
    },
  });
}
