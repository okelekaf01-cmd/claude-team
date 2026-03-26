export function createTeamState(config, goal, providerName) {
  const now = new Date();
  const state = {
    config: {
      ...config,
      mission: goal ? `Objective: ${goal}` : config.mission,
    },
    goal,
    providerName,
    tick: 0,
    paused: false,
    now,
    totals: {
      handoffs: 0,
      releases: 0,
    },
    agents: config.agents.map((agent) => ({
      ...agent,
      task: "standing by",
      status: "ready",
      load: Math.min(agent.load ?? 0.3, 0.24),
      confidence: agent.confidence ?? 0.8,
    })),
    tasks: [],
    events: [],
    artifactsDir: null,
  };

  pushEvent(state, `Operator objective received: ${goal}`);
  recalculate(state);
  return state;
}

export function bumpTick(state) {
  state.tick += 1;
  state.now = new Date();
  return state;
}

export function setArtifactsDir(state, artifactsDir) {
  state.artifactsDir = artifactsDir;
  return state;
}

export function pushEvent(state, message) {
  state.now = new Date();
  state.events.push({
    id: `${state.tick}-${state.events.length}`,
    at: state.now,
    message,
  });
  state.events = state.events.slice(-10);
  return recalculate(state);
}

export function upsertTask(state, task) {
  const existing = state.tasks.find((item) => item.id === task.id);
  if (existing) {
    Object.assign(existing, task);
  } else {
    state.tasks.push({
      progress: 0,
      priority: "medium",
      branch: "",
      status: "queued",
      ...task,
    });
  }
  return recalculate(state);
}

export function updateTask(state, taskId, updates) {
  const task = state.tasks.find((item) => item.id === taskId);
  if (!task) {
    return state;
  }
  Object.assign(task, updates);
  return recalculate(state);
}

export function setAgentState(state, agentId, updates) {
  const agent = state.agents.find((item) => item.id === agentId);
  if (!agent) {
    return state;
  }
  Object.assign(agent, updates);
  return recalculate(state);
}

export function recalculate(state) {
  const activeAgents = state.agents.filter((agent) => agent.status !== "ready").length;
  const queueDepth = state.tasks.filter((task) => task.status === "queued").length;
  const completed = state.tasks.filter((task) => task.status === "done").length;
  const confidence =
    state.agents.reduce((total, agent) => total + (agent.confidence ?? 0.8), 0) / Math.max(state.agents.length, 1);

  state.metrics = {
    activeAgents,
    queueDepth,
    completed,
    handoffs: state.totals.handoffs,
    releases: state.totals.releases,
    confidence,
  };

  return state;
}
