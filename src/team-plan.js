export async function createTeamPlan(options) {
  const providerName = options.providerName ?? options.config.orchestration.defaultProvider ?? "mock";
  const planner = findAgent(options.config, options.config.orchestration.plannerAgentId);
  const reviewer = findAgent(options.config, options.config.orchestration.reviewerAgentId);
  const workers = resolveWorkers(options.config);

  let planResult;
  let assignments;

  try {
    planResult = await options.providerRegistry.run(
      planner,
      buildPlannerPrompt(options.goal, workers, options.config),
      {
        mode: "plan",
        cwd: options.cwd,
        goal: options.goal,
        availableAgents: workers,
        providerName,
        signal: options.signal,
      },
    );

    assignments = normalizeAssignments(planResult.parsed ?? extractJson(planResult.text), workers, options.goal);
  } catch (error) {
    assignments = fallbackAssignments(workers, options.goal);
    if (options.onPlannerError) {
      options.onPlannerError(error);
    }
  }

  return {
    providerName,
    planner,
    reviewer,
    workers,
    assignments,
    planResult,
  };
}

export function buildPlannerPrompt(goal, workers, config) {
  const roster = workers
    .map((agent) => `- ${agent.id} (${agent.role}): ${agent.brief ?? agent.task}`)
    .join("\n");

  return [
    "You are the planner for a software agent team.",
    `Mission: ${config.mission}`,
    `Operator goal: ${goal}`,
    "",
    "Available workers:",
    roster,
    "",
    "Return ONLY JSON with this shape:",
    '{"tasks":[{"id":"task-id","agentId":"worker-id","title":"short title","prompt":"full worker instructions","deliverable":"what should come back","priority":"high|medium|low"}]}',
    "",
    "Rules:",
    "- assign at most one task to each worker",
    "- keep tasks complementary rather than redundant",
    "- prefer read-only exploration unless edits are explicitly requested",
    "- prompts must be self-contained and mention expected output structure",
  ].join("\n");
}

export function buildReviewPrompt(goal, workerResults) {
  const body = workerResults
    .map(
      (result) =>
        `## ${result.agent.name}\nTask: ${result.assignment.title}\nOutput:\n${trimForReview(result.output)}\n`,
    )
    .join("\n");

  return [
    "You are the reviewer for a coordinated software agent team.",
    `Operator goal: ${goal}`,
    "",
    "Merge the specialist outputs into one concise recommendation.",
    "Return sections in this order:",
    "1. Top Recommendation",
    "2. Key Findings",
    "3. Risks or Gaps",
    "4. Best Next Slice",
    "",
    body,
  ].join("\n");
}

export function normalizeAssignments(parsed, workers, goal) {
  const tasks = Array.isArray(parsed?.tasks) ? parsed.tasks : [];
  const validWorkerIds = new Set(workers.map((worker) => worker.id));

  const assignments = tasks
    .filter((task) => task && validWorkerIds.has(task.agentId))
    .slice(0, workers.length)
    .map((task, index) => ({
      id: task.id || `task-${task.agentId}-${index + 1}`,
      agentId: task.agentId,
      title: task.title || `Assignment ${index + 1}`,
      prompt: task.prompt || `Work on "${goal}" from your specialization and return a concise summary.`,
      deliverable: task.deliverable || "A concise specialist summary",
      priority: task.priority || "medium",
    }));

  return assignments.length > 0 ? assignments : fallbackAssignments(workers, goal);
}

export function fallbackAssignments(workers, goal) {
  return workers.map((worker, index) => ({
    id: `task-${worker.id}`,
    agentId: worker.id,
    title: `Specialist pass for ${worker.name}`,
    prompt: [
      `Operator goal: ${goal}`,
      `Your role: ${worker.role}`,
      `Your focus: ${worker.brief ?? worker.task}`,
      "",
      "Return sections in this order:",
      "1. Summary",
      "2. Key files or modules",
      "3. Risks or unknowns",
      "4. Recommended next step",
    ].join("\n"),
    deliverable: `${worker.name} specialist summary`,
    priority: index === 0 ? "high" : "medium",
  }));
}

export function findAgent(config, agentId) {
  return config.agents.find((agent) => agent.id === agentId) ?? config.agents[0];
}

export function resolveWorkers(config) {
  const workerIds = new Set(config.orchestration.workerAgentIds ?? []);
  return config.agents.filter((agent) => workerIds.has(agent.id));
}

export function laneStatus(laneId) {
  if (laneId === "command") {
    return "planning";
  }
  if (laneId === "explore") {
    return "researching";
  }
  if (laneId === "review") {
    return "reviewing";
  }
  return "coding";
}

function extractJson(value) {
  const fenced = value.match(/```json\s*([\s\S]*?)```/i);
  const raw = fenced ? fenced[1] : value;
  return JSON.parse(raw.trim());
}

function trimForReview(value) {
  return value.slice(0, 2200);
}
