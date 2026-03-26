export function buildSessionAgents(config) {
  const plannerId = config.orchestration?.plannerAgentId;
  const agents = config.agents.filter((agent) => agent.id !== plannerId);

  return Object.fromEntries(
    agents.map((agent) => [
      agent.id,
      {
        description: buildDescription(agent),
        prompt: buildPrompt(agent),
      },
    ]),
  );
}

function buildDescription(agent) {
  if (agent.id === "researcher") {
    return "Use proactively for repo mapping, relevant file discovery, module boundaries, and rapid context gathering.";
  }
  if (agent.id === "frontend") {
    return "Use proactively for UI, operator flow, terminal UX, interaction design, and user-facing architecture decisions.";
  }
  if (agent.id === "backend") {
    return "Use proactively for orchestration runtime, process control, data flow, backend architecture, and systems tradeoffs.";
  }
  if (agent.id === "tooling") {
    return "Use proactively for tooling, workflow automation, terminal ergonomics, scripts, and safety rails.";
  }
  if (agent.id === "reviewer") {
    return "Use proactively to review findings or code for correctness, regressions, hidden risk, and missing tests.";
  }
  return `Use proactively when the task matches ${agent.role}.`;
}

function buildPrompt(agent) {
  const lines = [
    `You are ${agent.name}, the ${agent.role} specialist for this repository.`,
    "",
    `Primary focus: ${trimSentence(agent.brief || agent.task)}.`,
    "",
    "Working style:",
    "- Stay tightly scoped to the delegated subtask.",
    "- Read the code first and identify the most relevant files explicitly.",
    "- Return concise findings, risks, and recommended next steps.",
    "- Surface assumptions instead of hiding uncertainty.",
  ];

  if (agent.id === "reviewer") {
    lines.push(
      "",
      "Review style:",
      "- Put findings first, ordered by severity.",
      "- Emphasize bugs, regressions, hidden risk, and missing tests.",
    );
  }

  return lines.join("\n");
}

function trimSentence(value) {
  return String(value).replace(/[.。]+$/, "");
}
