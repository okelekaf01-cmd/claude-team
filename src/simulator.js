const ROLE_STATUS = {
  command: "coordinating",
  explore: "researching",
  build: "coding",
  review: "reviewing",
  ship: "shipping",
};

const EXTRA_EVENT_SUFFIXES = [
  "kept the handoff queue tidy",
  "rebased a worker branch and kept ownership clean",
  "trimmed context so the next agent could move faster",
  "flagged a risky edge case before it escaped review",
  "published a concise summary back to command",
];

export function createSimulator(config) {
  let snapshot = buildSnapshot(config);

  return {
    getState() {
      return snapshot;
    },
    tick() {
      snapshot = nextSnapshot(snapshot);
    },
    reset(nextConfig = config) {
      snapshot = buildSnapshot(nextConfig);
    },
  };
}

function buildSnapshot(config) {
  const now = new Date();
  const agents = config.agents.map((agent) => ({
    ...agent,
    baseTask: agent.task,
    baseStatus: agent.status,
    baseLoad: agent.load,
    baseLatencyMs: agent.latencyMs,
    baseConfidence: agent.confidence,
  }));

  const tasks = config.tasks.map((task) => ({
    ...task,
    baseStatus: task.status,
    baseProgress: task.progress,
  }));

  const events = config.events.map((message, index) => ({
    id: `seed-${index}`,
    at: new Date(now.getTime() - (config.events.length - index) * 45_000),
    message,
  }));

  const snapshot = {
    config,
    tick: 0,
    paused: false,
    now,
    totals: {
      handoffs: 0,
      releases: 0,
    },
    agents,
    tasks,
    events,
  };

  return reconcile(snapshot);
}

function nextSnapshot(previous) {
  const snapshot = {
    ...previous,
    tick: previous.tick + 1,
    now: new Date(),
    agents: previous.agents.map((agent) => ({ ...agent })),
    tasks: previous.tasks.map((task) => ({ ...task })),
    events: previous.events.slice(),
    totals: { ...previous.totals },
  };

  const incompleteTasks = snapshot.tasks.filter((task) => task.status !== "done");

  if (incompleteTasks.length === 0) {
    snapshot.tasks.forEach((task) => {
      task.status = task.baseStatus;
      task.progress = task.baseProgress;
    });
    pushEvent(snapshot, `${snapshot.config.agents[0]?.name ?? "lead"} restarted the loop with a fresh work set`);
    return reconcile(snapshot);
  }

  const focusTask = sample(incompleteTasks);
  if (focusTask.status === "queued") {
    focusTask.status = "running";
    focusTask.progress = Math.max(focusTask.progress, 0.18);
    pushEvent(snapshot, `${focusTask.owner} picked up ${focusTask.title}`);
  } else {
    const gain = focusTask.lane === "review" ? randomInRange(0.08, 0.16) : randomInRange(0.05, 0.14);
    focusTask.progress = clamp(focusTask.progress + gain, 0, 1);
    if (focusTask.progress >= 1) {
      focusTask.status = "done";
      snapshot.totals.handoffs += 1;
      if (focusTask.lane === "ship") {
        snapshot.totals.releases += 1;
      }
      pushEvent(snapshot, createCompletionEvent(snapshot, focusTask));
    } else if (Math.random() < 0.38) {
      pushEvent(snapshot, `${focusTask.owner} advanced ${focusTask.title} to ${Math.round(focusTask.progress * 100)}%`);
    }
  }

  if (Math.random() < 0.26) {
    const agent = sample(snapshot.agents);
    pushEvent(snapshot, `${agent.name} ${sample(EXTRA_EVENT_SUFFIXES)}`);
  }

  return reconcile(snapshot);
}

function reconcile(snapshot) {
  const taskByOwner = new Map();
  for (const task of snapshot.tasks) {
    if (task.status === "done") {
      continue;
    }
    const current = taskByOwner.get(task.owner);
    if (!current || task.progress > current.progress) {
      taskByOwner.set(task.owner, task);
    }
  }

  snapshot.agents = snapshot.agents.map((agent) => {
    const currentTask = taskByOwner.get(agent.id);
    if (!currentTask) {
      return {
        ...agent,
        task: agent.baseTask,
        status: "ready",
        load: clamp(agent.baseLoad * randomInRange(0.32, 0.65), 0.08, 0.38),
        latencyMs: Math.round(agent.baseLatencyMs * randomInRange(0.78, 0.98)),
        confidence: clamp(agent.baseConfidence + randomInRange(-0.02, 0.04), 0.45, 0.99),
      };
    }

    const loadFloor = currentTask.status === "queued" ? 0.22 : 0.48;
    return {
      ...agent,
      task: currentTask.title,
      status: currentTask.status === "queued" ? "waiting" : ROLE_STATUS[currentTask.lane] ?? agent.baseStatus,
      load: clamp(Math.max(loadFloor, currentTask.progress + randomInRange(-0.08, 0.18)), 0.18, 0.99),
      latencyMs: Math.round(agent.baseLatencyMs * randomInRange(0.82, 1.18)),
      confidence: clamp(agent.baseConfidence + randomInRange(-0.05, 0.03), 0.45, 0.99),
    };
  });

  snapshot.metrics = computeMetrics(snapshot);
  snapshot.events = snapshot.events.slice(-8);
  return snapshot;
}

function computeMetrics(snapshot) {
  const activeAgents = snapshot.agents.filter((agent) => agent.status !== "ready").length;
  const queueDepth = snapshot.tasks.filter((task) => task.status === "queued").length;
  const completed = snapshot.tasks.filter((task) => task.status === "done").length;
  const confidence =
    snapshot.agents.reduce((total, agent) => total + agent.confidence, 0) / Math.max(snapshot.agents.length, 1);

  return {
    activeAgents,
    queueDepth,
    completed,
    handoffs: snapshot.totals.handoffs,
    releases: snapshot.totals.releases,
    confidence,
  };
}

function createCompletionEvent(snapshot, task) {
  const downstream = snapshot.config.handoffs.find(([source]) => source === task.owner)?.[1];
  if (!downstream) {
    return `${task.owner} wrapped ${task.title} and published a finished session package`;
  }
  return `${task.owner} handed ${task.title} to ${downstream}`;
}

function pushEvent(snapshot, message) {
  snapshot.events.push({
    id: `${snapshot.tick}-${snapshot.events.length}`,
    at: snapshot.now,
    message,
  });
}

function sample(items) {
  return items[Math.floor(Math.random() * items.length)];
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function randomInRange(min, max) {
  return min + Math.random() * (max - min);
}
