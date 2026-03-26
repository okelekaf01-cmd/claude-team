import fs from "node:fs/promises";
import path from "node:path";

export async function ensureProjectSubagents(options) {
  const subagentsDir = path.join(options.cwd, options.config.boss?.subagentsDir ?? ".claude/agents");
  await fs.mkdir(subagentsDir, { recursive: true });

  const subagents = options.config.agents.filter((agent) => agent.id !== options.config.orchestration.plannerAgentId);
  const writtenFiles = [];

  for (const agent of subagents) {
    const filePath = path.join(subagentsDir, `${agent.id}.md`);
    await fs.writeFile(filePath, renderSubagentFile(agent), "utf8");
    writtenFiles.push(filePath);
  }

  return {
    subagentsDir,
    writtenFiles,
    subagents,
  };
}

function renderSubagentFile(agent) {
  const description = buildDescription(agent);
  const tools = selectTools(agent).join(", ");

  return [
    "---",
    `name: ${agent.id}`,
    `description: ${description}`,
    "model: inherit",
    `tools: ${tools}`,
    "---",
    "",
    `You are ${agent.name}, the ${agent.role} specialist for this repository.`,
    "",
    `Primary focus: ${trimSentence(agent.brief || agent.task)}.`,
    "",
    "Working style:",
    "- Stay tightly scoped to the delegated subtask.",
    "- Read the code first and name the most relevant files explicitly.",
    "- Return concise findings, risks, and recommended next steps.",
    "- When proposing code changes, explain the smallest safe slice first.",
    "- Surface assumptions instead of hiding uncertainty.",
    ...(agent.id === "reviewer"
      ? [
          "",
          "Review style:",
          "- Prioritize bugs, regressions, hidden risks, and missing tests.",
          "- Keep summaries brief and findings first.",
        ]
      : []),
    "",
  ].join("\n");
}

function buildDescription(agent) {
  if (agent.id === "researcher") {
    return "Use PROACTIVELY for repo mapping, finding relevant files, understanding module boundaries, or building context fast.";
  }
  if (agent.id === "frontend") {
    return "Use PROACTIVELY for terminal UX, operator flow, UI architecture, interaction design, or user-facing tradeoffs.";
  }
  if (agent.id === "backend") {
    return "Use PROACTIVELY for orchestration runtime, process control, backend architecture, execution flow, or systems tradeoffs.";
  }
  if (agent.id === "tooling") {
    return "Use PROACTIVELY for developer workflow, process management, safety rails, automation, scripts, or terminal tooling.";
  }
  if (agent.id === "reviewer") {
    return "Use PROACTIVELY to review proposals or code for correctness, regressions, risk, and missing tests before committing to a direction.";
  }
  return `Use PROACTIVELY when the task matches ${agent.role}.`;
}

function selectTools(agent) {
  if (agent.id === "reviewer" || agent.id === "researcher") {
    return ["Read", "Glob", "Grep", "LS", "Bash"];
  }

  return ["Read", "Glob", "Grep", "LS", "Bash", "Edit", "Write"];
}

function trimSentence(value) {
  return String(value).replace(/[.。]+$/, "");
}
