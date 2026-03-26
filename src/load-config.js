import fs from "node:fs/promises";
import path from "node:path";

const DEFAULT_CONFIG_FILE = "tide.config.json";

export async function loadConfig(cwd, overridePath) {
  const configPath = path.resolve(cwd, overridePath ?? DEFAULT_CONFIG_FILE);
  const raw = await fs.readFile(configPath, "utf8");
  const parsed = JSON.parse(raw);

  return {
    path: configPath,
    data: normalizeConfig(parsed),
  };
}

function normalizeConfig(config) {
  return {
    title: config.title ?? "Tide Commander",
    teamName: config.teamName ?? "Claude Code Agent Team",
    mission:
      config.mission ??
      "Watch the whole agent crew from one terminal while command, build, review, and ship move together.",
    refreshMs: Number(config.refreshMs ?? 900),
    orchestration: {
      defaultProvider: config.orchestration?.defaultProvider ?? "mock",
      plannerAgentId: config.orchestration?.plannerAgentId ?? firstAgentId(config.agents),
      reviewerAgentId:
        config.orchestration?.reviewerAgentId ?? config.agents?.find((agent) => agent.lane === "review")?.id,
      workerAgentIds:
        config.orchestration?.workerAgentIds ??
        (Array.isArray(config.agents) ? config.agents.filter((agent) => agent.lane !== "command" && agent.lane !== "review").map((agent) => agent.id) : []),
      artifactDir: config.orchestration?.artifactDir ?? ".tide/runs",
      maxParallel: Number(config.orchestration?.maxParallel ?? 3),
    },
    boss: {
      defaultProvider: config.boss?.defaultProvider ?? "claudeBoss",
      artifactDir: config.boss?.artifactDir ?? ".tide/boss",
      subagentsDir: config.boss?.subagentsDir ?? ".claude/agents",
      attachByDefault: config.boss?.attachByDefault ?? true,
    },
    tmux: {
      defaultProvider: config.tmux?.defaultProvider ?? "claudeInteractive",
      sessionPrefix: config.tmux?.sessionPrefix ?? "tide",
      layout: config.tmux?.layout ?? "even-horizontal",
      artifactDir: config.tmux?.artifactDir ?? ".tide/live",
      windowName: config.tmux?.windowName ?? "agent-team",
      attachByDefault: config.tmux?.attachByDefault ?? true,
      borderColor: config.tmux?.borderColor ?? "colour244",
      activeBorderColor: config.tmux?.activeBorderColor ?? "colour46",
    },
    providers: normalizeProviders(config.providers),
    lanes: Array.isArray(config.lanes) ? config.lanes : [],
    agents: Array.isArray(config.agents)
      ? config.agents.map((agent) => ({
          id: agent.id,
          name: agent.name ?? agent.id,
          role: agent.role ?? "agent",
          lane: agent.lane ?? "build",
          task: agent.task ?? "watch the queue",
          status: agent.status ?? "ready",
          load: clamp(agent.load ?? 0.3, 0, 1),
          latencyMs: Math.max(50, Number(agent.latencyMs ?? 200)),
          confidence: clamp(agent.confidence ?? 0.8, 0, 1),
          provider: agent.provider ?? config.orchestration?.defaultProvider ?? "mock",
          brief: agent.brief ?? "",
        }))
      : [],
    handoffs: Array.isArray(config.handoffs) ? config.handoffs : [],
    tasks: Array.isArray(config.tasks)
      ? config.tasks.map((task) => ({
          id: task.id,
          title: task.title ?? task.id,
          lane: task.lane ?? "build",
          owner: task.owner,
          status: task.status ?? "queued",
          progress: clamp(task.progress ?? 0, 0, 1),
          branch: task.branch ?? "",
          priority: task.priority ?? "medium",
        }))
      : [],
    events: Array.isArray(config.events) ? config.events : [],
  };
}

function normalizeProviders(providers) {
  if (!providers || typeof providers !== "object") {
    return {
      mock: {
        type: "mock",
        minDelayMs: 700,
        maxDelayMs: 1600,
      },
    };
  }

  return Object.fromEntries(
    Object.entries(providers).map(([name, provider]) => [
      name,
      {
        type: provider.type ?? "mock",
        ...provider,
      },
    ]),
  );
}

function firstAgentId(agents) {
  return Array.isArray(agents) && agents.length > 0 ? agents[0].id : "lead";
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}
