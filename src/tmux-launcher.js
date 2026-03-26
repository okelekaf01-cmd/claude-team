import fs from "node:fs/promises";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

import { createProviderRegistry } from "./providers.js";
import { createTeamPlan, fallbackAssignments, findAgent, resolveWorkers } from "./team-plan.js";

const execFileAsync = promisify(execFile);

export async function launchTmuxTeam(options) {
  const tmuxConfig = options.config.tmux ?? {};
  const providerName = options.providerName ?? tmuxConfig.defaultProvider ?? "claudeInteractive";
  const sessionName = sanitizeSessionName(options.sessionName || defaultSessionName(tmuxConfig.sessionPrefix ?? "tide"));
  const targetCwd = options.targetCwd ?? options.cwd;

  await ensureTmuxAvailable();
  await ensureSessionMissing(sessionName);

  const plan = await buildWallPlan({
    config: options.config,
    teamHome: options.cwd,
    targetCwd,
    goal: options.goal,
    providerName,
    signal: options.signal,
  });

  const sessionDir = await prepareSessionArtifacts({
    cwd: options.cwd,
    targetCwd,
    config: options.config,
    goal: options.goal,
    plan,
    sessionName,
  });
  const panes = buildPaneDefinitions({
    cwd: options.cwd,
    targetCwd,
    config: options.config,
    sessionDir,
    providerName,
    plan,
  });

  await createTmuxSession({
    cwd: options.cwd,
    sessionName,
    windowName: tmuxConfig.windowName ?? "agent-team",
    layout: tmuxConfig.layout ?? "even-horizontal",
    borderColor: tmuxConfig.borderColor ?? "colour244",
    activeBorderColor: tmuxConfig.activeBorderColor ?? "colour46",
    panes,
    targetCwd,
  });
  await startSessionController({
    teamHome: options.cwd,
    sessionRoot: sessionDir,
    sessionName,
  });

  if (options.attach) {
    await attachSession(sessionName);
  }

  return {
    sessionName,
    sessionDir,
    panes,
    attachCommand: `tmux attach-session -t ${sessionName}`,
  };
}

export async function dispatchToTmuxPane(options) {
  await ensureTmuxAvailable();
  const paneTarget = await resolvePaneTarget(options.sessionName, options.agentId);
  await runTmux(["send-keys", "-t", paneTarget, options.message, "C-m"]);
  return {
    paneTarget,
  };
}

async function prepareSessionArtifacts(options) {
  const sessionRoot = path.join(options.cwd, options.config.tmux?.artifactDir ?? ".tide/live", options.sessionName);
  const tasksDir = path.join(sessionRoot, "tasks");
  const promptsDir = path.join(sessionRoot, "prompts");
  const reportsDir = path.join(sessionRoot, "reports");
  const statusDir = path.join(sessionRoot, "status");
  const cardsDir = path.join(sessionRoot, "cards");
  const inboxDir = path.join(sessionRoot, "inbox");
  const boardDir = path.join(sessionRoot, "board");
  const prdDir = path.join(sessionRoot, "prd");
  const issuesDir = path.join(sessionRoot, "issues");
  const memoryDir = path.join(sessionRoot, "memory");

  await fs.mkdir(tasksDir, { recursive: true });
  await fs.mkdir(promptsDir, { recursive: true });
  await fs.mkdir(reportsDir, { recursive: true });
  await fs.mkdir(statusDir, { recursive: true });
  await fs.mkdir(cardsDir, { recursive: true });
  await fs.mkdir(inboxDir, { recursive: true });
  await fs.mkdir(boardDir, { recursive: true });
  await fs.mkdir(prdDir, { recursive: true });
  await fs.mkdir(issuesDir, { recursive: true });
  await fs.mkdir(memoryDir, { recursive: true });

  const assignmentByAgent = new Map(options.plan.assignments.map((assignment) => [assignment.agentId, assignment]));
  const agents = [options.plan.planner, ...options.plan.workers, options.plan.reviewer].filter(Boolean);

  const metadata = {
    sessionName: options.sessionName,
    goal: options.goal,
    provider: options.plan.providerName,
    targetCwd: options.targetCwd,
    agents: agents.map((agent) => ({
      id: agent.id,
      name: agent.name,
      role: agent.role,
      lane: agent.lane,
    })),
  };

  await fs.writeFile(
    path.join(sessionRoot, "goal.md"),
    [
      `# Goal`,
      "",
      options.goal,
      "",
      `Workspace: ${options.targetCwd}`,
      `Team Home: ${options.cwd}`,
      `Session: ${options.sessionName}`,
      `Provider: ${options.plan.providerName}`,
    ].join("\n"),
  );

  await fs.writeFile(
    path.join(sessionRoot, "README.md"),
    [
      `# Tide Commander Live Session`,
      "",
      `Session: ${options.sessionName}`,
      `Workspace: ${options.targetCwd}`,
      `Team Home: ${options.cwd}`,
      "",
      "Folders:",
      "- prd/: PRD source of truth for the current objective",
      "- issues/: issue-sized work packets and ownership",
      "- memory/: shared summary, decisions, and open questions",
      "- tasks/: one task brief per agent",
      "- prompts/: startup prompts used to launch each pane",
      "- reports/: each agent writes its latest useful summary here",
      "- status/: short heartbeat notes from each pane",
      "",
      "Recommended habit:",
      "- lead writes or refreshes prd/PRD.md first",
      "- lead expands issue packets in issues/ before broad delegation",
      "- everyone reads memory/TEAM_MEMORY.md before large decisions",
      "- workers keep writing concise checkpoints to their report file",
      "- lead maintains coordination and can refine task files",
      "- reviewer watches reports/ and writes final-review.md",
    ].join("\n"),
  );

  await fs.writeFile(path.join(sessionRoot, "plan.json"), JSON.stringify({ goal: options.goal, tasks: options.plan.assignments }, null, 2));
  await fs.writeFile(path.join(sessionRoot, "session.json"), JSON.stringify(metadata, null, 2));
  await fs.writeFile(path.join(prdDir, "PRD.md"), buildPrdTemplate(options.goal));
  await fs.writeFile(path.join(issuesDir, "README.md"), buildIssuesReadme());
  await writeIssueSeedFiles(issuesDir, options.plan);
  await fs.writeFile(path.join(memoryDir, "TEAM_MEMORY.md"), buildTeamMemoryTemplate(options.goal));
  await fs.writeFile(path.join(memoryDir, "DECISIONS.md"), buildDecisionsTemplate());
  await fs.writeFile(path.join(memoryDir, "OPEN_QUESTIONS.md"), buildOpenQuestionsTemplate());
  await fs.writeFile(path.join(boardDir, "task-board.md"), buildTaskBoard(options.plan, agents));
  await fs.writeFile(path.join(boardDir, "handoff-rules.md"), buildHandoffRules());
  await fs.writeFile(
    path.join(sessionRoot, "coordination.md"),
    [
      "# Coordination Notes",
      "",
      "- Lead owns assignment, reprioritization, and final synthesis.",
      "- Workers should prefer the task board, inbox, and their own task/report files.",
      "- Reviewer waits for reports, pressure-tests them, and publishes final-review.md.",
    ].join("\n"),
  );

  await fs.writeFile(
    path.join(cardsDir, "team.txt"),
    buildTeamRoleCard({
      goal: options.goal,
      targetCwd: options.targetCwd,
      agents,
      assignmentByAgent,
      plannerId: options.plan.planner?.id,
      reviewerId: options.plan.reviewer?.id,
    }),
  );

  for (const agent of agents) {
    const taskFile = path.join(tasksDir, `${agent.id}.md`);
    const promptFile = path.join(promptsDir, `${agent.id}.txt`);
    const reportFile = path.join(reportsDir, `${agent.id}.md`);
    const statusFile = path.join(statusDir, `${agent.id}.md`);
    const inboxFile = path.join(inboxDir, `${agent.id}.md`);

    await fs.writeFile(taskFile, buildTaskFile({
      agent,
      sessionRoot,
      goal: options.goal,
      assignment: assignmentByAgent.get(agent.id),
      agents,
      reviewerId: options.plan.reviewer?.id,
      plannerId: options.plan.planner?.id,
    }));

    await fs.writeFile(
      promptFile,
      buildPromptFile({
        agent,
        sessionRoot,
        taskFile,
        reportFile,
        statusFile,
        inboxFile,
        reviewerId: options.plan.reviewer?.id,
        plannerId: options.plan.planner?.id,
      }),
    );
  }

  return sessionRoot;
}

function buildPaneDefinitions(options) {
  const provider = options.config.providers?.[options.providerName];
  const agents = [options.plan.planner, ...options.plan.workers, options.plan.reviewer].filter(Boolean);
  const teamCardPath = path.join(options.sessionDir, "cards", "team.txt");

  return agents.map((agent, index) => {
    const promptPath = path.join(options.sessionDir, "prompts", `${agent.id}.txt`);
    const scriptPath = path.join(options.sessionDir, "scripts", `${String(index).padStart(2, "0")}-${agent.id}.sh`);
    const runtimeSettingsPath = path.join(options.sessionDir, "settings", `${agent.id}.json`);
    return {
      agent,
      agentId: agent.id,
      title: `${agent.id} | ${agent.role}`,
      scriptPath,
      runtimeSettingsPath,
      command: buildInteractiveCommand({
        teamHome: options.cwd,
        targetCwd: options.targetCwd,
        runtimeSettingsPath,
        promptPath,
        agent,
        provider,
        teamCardPath,
      }),
    };
  });
}

async function createTmuxSession(options) {
  for (const pane of options.panes) {
    await writeRuntimeSettings(path.dirname(path.dirname(pane.runtimeSettingsPath)), options.cwd, pane.agent);
  }
  await writePaneScripts(options.panes, options.targetCwd);
  await runTmux(["new-session", "-d", "-s", options.sessionName, "-n", options.windowName, "-c", options.targetCwd]);

  const paneIds = await createWallPaneLayout(options);
  await runTmux(["set-option", "-t", options.sessionName, "mouse", "on"]);
  await runTmux(["set-option", "-t", options.sessionName, "remain-on-exit", "on"]);
  await runTmux(["set-option", "-t", options.sessionName, "pane-border-status", "top"]);
  await runTmux(["set-option", "-t", options.sessionName, "pane-border-style", `fg=${options.borderColor}`]);
  await runTmux(["set-option", "-t", options.sessionName, "pane-active-border-style", `fg=${options.activeBorderColor}`]);
  await runTmux(["set-option", "-t", options.sessionName, "pane-border-format", "#{pane_index} #{pane_title}"]);
  await runTmux(["set-window-option", "-t", `${options.sessionName}:0`, "synchronize-panes", "off"]);

  for (let index = 0; index < options.panes.length; index += 1) {
    const pane = options.panes[index];
    const paneTarget = paneIds[index] ?? `${options.sessionName}:0.${index}`;
    await runTmux(["select-pane", "-t", paneTarget, "-T", pane.title]);
    await runTmux(["select-pane", "-t", paneTarget, "-P", buildPaneStyle(pane.agentId)]);
    await runTmux(["send-keys", "-t", paneTarget, sh(pane.scriptPath), "C-m"]);
  }
}

function buildInteractiveCommand(options) {
  if (!options.provider || options.provider.type !== "claude") {
    return `printf '%s\n' ${sh(`Unsupported interactive provider for ${options.agent.id}`)}`;
  }

  const parts = [options.provider.command ?? "claude"];
  if (options.provider.model) {
    parts.push("--model", options.provider.model);
  }
  if (options.provider.effort) {
    parts.push("--effort", options.provider.effort);
  }
  if (options.provider.permissionMode) {
    parts.push("--permission-mode", options.provider.permissionMode);
  }
  if (options.provider.appendSystemPrompt) {
    parts.push("--append-system-prompt", options.provider.appendSystemPrompt);
  }
  parts.push("--settings", options.runtimeSettingsPath);
  parts.push("--add-dir", options.targetCwd);
  parts.push("-n", options.agent.name);

  const command = parts.map(sh).join(" ");
  return [
    `cd ${sh(options.targetCwd)}`,
    `if [ -f ${sh(options.teamCardPath)} ]; then cat ${sh(options.teamCardPath)}; fi`,
    `printf '\\n'`,
    `exec ${command} "$(cat ${sh(options.promptPath)})"`,
  ].join(" && ");
}

function buildTaskFile(options) {
  if (options.agent.id === options.plannerId) {
    return [
      `# ${options.agent.name}`,
      "",
      `Role: ${options.agent.role}`,
      "",
      "Responsibilities:",
      "- Read goal.md and plan.json first.",
      "- Write or refine prd/PRD.md before broad delegation.",
      "- Expand the current objective into issue-sized packets in issues/.",
      "- Maintain board/task-board.md as the canonical assignment board.",
      "- Monitor inbox/ and reports/ for worker progress, blockers, and completed handoffs.",
      "- Route work at issue granularity, not vague epic granularity.",
      "- When a worker finishes, update the board and route the next issue.",
      "",
      "Available teammates:",
      ...options.agents.map((agent) => `- ${agent.id}: ${agent.role}`),
    ].join("\n");
  }

  if (options.agent.id === options.reviewerId) {
    return [
      `# ${options.agent.name}`,
      "",
      `Role: ${options.agent.role}`,
      "",
      "Responsibilities:",
      "- Watch reports/ for incoming worker summaries.",
      "- Read prd/PRD.md, issues/, coordination.md, and board/task-board.md for current direction from lead.",
      "- Write a merged recommendation to reports/final-review.md when enough issue evidence exists.",
      "- Call out gaps or conflicts between specialist outputs.",
    ].join("\n");
  }

  return [
    `# ${options.agent.name}`,
    "",
    `Role: ${options.agent.role}`,
    "",
    `Task: ${options.assignment?.title ?? `Support the goal: ${options.goal}`}`,
    "",
    options.assignment?.prompt ?? "Inspect the repository, stay within your specialty, and produce a useful summary.",
    "",
    `Deliverable: ${options.assignment?.deliverable ?? "A concise specialist report"}`,
    "",
    "Collaboration rules:",
    "- Check prd/PRD.md, issues/, board/task-board.md, and inbox/<agent>.md before starting or changing direction.",
    "- Claim an issue by updating its Status, Claimed by, and Last updated fields before deep work.",
    "- Keep your own progress in status/<agent>.md.",
    "- Write or refresh your report in reports/<agent>.md.",
    "- When finished, set the issue status to done and refresh Last updated.",
    "- When blocked or done, leave a short handoff note in inbox/lead.md.",
    "- Do not overwrite another agent's files.",
  ].join("\n");
}

function buildPromptFile(options) {
  const relativeSessionRoot = options.sessionRoot;
  return [
    `You are ${options.agent.name}, the ${options.agent.role} in a tmux-based software agent team.`,
    "",
    `Shared session directory: ${relativeSessionRoot}`,
    `Read this task file first: ${options.taskFile}`,
    `PRD source of truth: ${path.join(options.sessionRoot, "prd", "PRD.md")}`,
    `Issue packets directory: ${path.join(options.sessionRoot, "issues")}`,
    `Shared memory summary: ${path.join(options.sessionRoot, "memory", "TEAM_MEMORY.md")}`,
    `Shared decisions log: ${path.join(options.sessionRoot, "memory", "DECISIONS.md")}`,
    `Open questions log: ${path.join(options.sessionRoot, "memory", "OPEN_QUESTIONS.md")}`,
    `Write your main summary here: ${options.reportFile}`,
    `Write quick heartbeat notes here: ${options.statusFile}`,
    `Your inbox file is here: ${options.inboxFile}`,
    "",
    "Operating rules:",
    "- Stay in this repository unless the task explicitly requires otherwise.",
    "- Keep your terminal output visible and useful for a human operator watching the panes.",
    "- Read the shared memory files before large decisions and refresh them when you learn something important.",
    "- Update your report file whenever you reach a useful checkpoint.",
    "- Update your status file with a short note when you start, when blocked, and when done.",
    "- Work at issue granularity, not vague feature granularity.",
    "",
    options.agent.id === options.plannerId
      ? "Start by reading goal.md, prd/PRD.md, plan.json, board/task-board.md, coordination.md, and inbox/lead.md. First produce or refine prd/PRD.md. Then turn the work into issue-sized packets inside issues/, update issue metadata, update the board, and assign workers only issue-granularity tasks."
      : options.agent.id === options.reviewerId
        ? "Start by reading goal.md, prd/PRD.md, issues/, board/task-board.md, and reports/. Once enough issue-level worker reports exist, write reports/final-review.md and notify lead in inbox/lead.md."
        : "Start by reading goal.md, prd/PRD.md, issues/, board/task-board.md, your inbox file, and your task file. Pick up or continue one issue-sized packet, claim it in the issue metadata, do the work, and publish checkpoints into your report file. When blocked or done, update the issue metadata and notify lead via inbox/lead.md.",
  ].join("\n");
}

function buildTeamRoleCard(options) {
  const lines = [];
  lines.push("============================================================");
  lines.push("TIDE COMMANDER TEAM ROSTER");
  lines.push("============================================================");
  lines.push(`Target: ${options.targetCwd}`);
  lines.push(`Initial goal: ${options.goal}`);
  lines.push("");

  for (const agent of options.agents) {
    const roleKind =
      agent.id === options.plannerId ? "BOSS" : agent.id === options.reviewerId ? "REVIEW" : agent.lane.toUpperCase();
    const assignment = options.assignmentByAgent.get(agent.id);
    lines.push(`[${roleKind}] ${agent.name} :: ${agent.role}`);
    lines.push(`focus: ${agent.brief || agent.task}`);
    if (assignment?.title) {
      lines.push(`initial task: ${assignment.title}`);
    }
    lines.push("");
  }

  lines.push("Tips:");
  lines.push("- lead owns delegation and summaries");
  lines.push("- workers stay scoped and publish concise outputs");
  lines.push("- reviewer pressure-tests the direction at the end");
  lines.push("============================================================");
  return lines.join("\n");
}

function buildTaskBoard(plan, agents) {
  const assignmentByAgent = new Map(plan.assignments.map((assignment) => [assignment.agentId, assignment]));
  const lines = [];
  lines.push("# Task Board");
  lines.push("");
  lines.push("## Active assignments");
  lines.push("");

  for (const agent of agents) {
    const assignment = assignmentByAgent.get(agent.id);
    if (!assignment && agent.id === plan.reviewer?.id) {
      lines.push(`- [ ] ${agent.id}: stand by for specialist reports`);
      continue;
    }
    if (!assignment) {
      lines.push(`- [ ] ${agent.id}: stand by for assignment`);
      continue;
    }
    lines.push(`- [ ] ${agent.id}: ${assignment.title}`);
  }

  lines.push("");
  lines.push("## Done");
  lines.push("");
  lines.push("- none yet");
  lines.push("");
  lines.push("## Rules");
  lines.push("");
  lines.push("- lead updates this board when assignments change");
  lines.push("- workers read this board before starting new work");
  lines.push("- reviewer uses this board to know what evidence should exist");
  return lines.join("\n");
}

function buildHandoffRules() {
  return [
    "# Handoff Rules",
    "",
    "1. Lead is the source of truth for assignment and priority.",
    "2. Workers leave a concise note in inbox/lead.md when blocked, done, or waiting for a decision.",
    "3. Reviewer reads reports/ and inbox/lead.md before publishing final-review.md.",
    "4. No agent should rewrite another agent's report or status file.",
    "5. Lead should refresh the PRD first, then break work into issue-sized packets before broad delegation.",
  ].join("\n");
}

function buildPrdTemplate(goal) {
  return [
    "# PRD",
    "",
    `Goal seed: ${goal}`,
    "",
    "## Problem Statement",
    "",
    "Describe the problem from the operator or user point of view.",
    "",
    "## Solution",
    "",
    "Describe the intended solution and user-visible outcomes.",
    "",
    "## User Stories",
    "",
    "1. As a ..., I want ..., so that ...",
    "",
    "## Implementation Decisions",
    "",
    "- Modules or surfaces likely to change",
    "- Architectural clarifications",
    "- Technical constraints or dependencies",
    "",
    "## Testing Decisions",
    "",
    "- What good tests should prove",
    "- Which paths should be covered first",
    "",
    "## Out of Scope",
    "",
    "-",
    "",
    "## Further Notes",
    "",
    "-",
  ].join("\n");
}

function buildIssuesReadme() {
  return [
    "# Issue Packets",
    "",
    "Lead should expand the PRD into issue-sized packets here.",
    "",
    "Suggested naming:",
    "- 01-short-title.md",
    "- 02-short-title.md",
    "",
    "Expected metadata at the top of each issue:",
    "- Suggested owner",
    "- Priority",
    "- Status",
    "- Claimed by",
    "- Last updated",
    "- Blocked by",
    "",
    "Each issue should be small enough for one worker to own without broad coordination overhead.",
  ].join("\n");
}

async function writeIssueSeedFiles(issuesDir, plan) {
  let index = 1;
  for (const assignment of plan.assignments) {
    const slug = slugify(assignment.title, assignment.agentId);
    const filename = `${String(index).padStart(2, "0")}-${slug}.md`;
    const issuePath = path.join(issuesDir, filename);
    await fs.writeFile(
      issuePath,
      [
        `# ISSUE-${String(index).padStart(2, "0")} ${assignment.title}`,
        "",
        `Suggested owner: ${assignment.agentId}`,
        `Priority: ${assignment.priority}`,
        "Status: drafted",
        "Claimed by: ",
        "Last updated: ",
        "Blocked by: ",
        "",
        "## What to build",
        "",
        assignment.prompt,
        "",
        "## Acceptance criteria",
        "",
        "- [ ] Deliver the requested issue-sized output",
        "- [ ] Update the matching report file with a concise summary",
        "- [ ] Notify lead in inbox/lead.md when done or blocked",
        "",
        "## Notes",
        "",
        assignment.deliverable,
      ].join("\n"),
      "utf8",
    );
    index += 1;
  }
}

function slugify(value, fallback = "issue") {
  const slug = String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || fallback;
}

function buildTeamMemoryTemplate(goal) {
  return [
    "# Team Memory",
    "",
    `Current goal: ${goal}`,
    "",
    "## Shared understanding",
    "",
    "- Capture repo facts that multiple agents need.",
    "- Summarize what has already been validated.",
    "",
    "## Current direction",
    "",
    "-",
    "",
    "## Recent important findings",
    "",
    "-",
  ].join("\n");
}

function buildDecisionsTemplate() {
  return [
    "# Decisions",
    "",
    "- Record important team decisions here.",
    "- Include rationale and affected issue ids if relevant.",
  ].join("\n");
}

function buildOpenQuestionsTemplate() {
  return [
    "# Open Questions",
    "",
    "- Track unresolved questions that can block issue execution.",
    "- Lead should prune this as decisions are made.",
  ].join("\n");
}

async function attachSession(sessionName) {
  await new Promise((resolve, reject) => {
    const child = spawn("tmux", ["attach-session", "-t", sessionName], {
      stdio: "inherit",
    });

    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`tmux attach exited with code ${code}`));
    });
  });
}

async function buildWallPlan(options) {
  const providerRegistry = createProviderRegistry(options.config);

  try {
    const plan = await createTeamPlan({
      config: options.config,
      cwd: options.targetCwd,
      goal: options.goal,
      providerName: options.providerName,
      providerRegistry,
      signal: options.signal,
    });
    return plan;
  } catch {
    const planner = findAgent(options.config, options.config.orchestration.plannerAgentId);
    const reviewer = findAgent(options.config, options.config.orchestration.reviewerAgentId);
    const workers = resolveWorkers(options.config);
    return {
      providerName: options.providerName,
      planner,
      reviewer,
      workers,
      assignments: fallbackAssignments(workers, options.goal),
      planResult: null,
    };
  }
}

async function writePaneScripts(panes, targetCwd) {
  for (const pane of panes) {
    await fs.mkdir(path.dirname(pane.scriptPath), { recursive: true });
    await fs.writeFile(
      pane.scriptPath,
      [
        "#!/bin/zsh",
        "set -e",
        "printf '\\033[2J\\033[H\\033[?25h'",
        `cd ${sh(targetCwd)}`,
        pane.command,
        "",
      ].join("\n"),
      "utf8",
    );
    await fs.chmod(pane.scriptPath, 0o755);
  }
}

async function writeRuntimeSettings(sessionDir, teamHome, agent) {
  const settingsDir = path.join(sessionDir, "settings");
  await fs.mkdir(settingsDir, { recursive: true });
  const settingsPath = path.join(settingsDir, `${agent.id}.json`);
  const baseSettingsPath = path.join(teamHome, ".claude", "settings.local.json");
  const baseSettings = JSON.parse(await fs.readFile(baseSettingsPath, "utf8"));
  const statusLineCommand = `node ${sh(path.join(teamHome, "src/statusline.js"))} --role ${sh(agent.role)} --agent-id ${sh(agent.id)}`;
  const merged = {
    ...baseSettings,
    statusLine: {
      type: "command",
      command: statusLineCommand,
      padding: 0,
    },
  };
  await fs.writeFile(settingsPath, JSON.stringify(merged, null, 2), "utf8");
  return settingsPath;
}

async function startSessionController(options) {
  const child = spawn(
    "node",
    [
      path.join(options.teamHome, "src/session-controller.js"),
      "--team-home",
      options.teamHome,
      "--session-root",
      options.sessionRoot,
      "--session-name",
      options.sessionName,
    ],
    {
      cwd: options.teamHome,
      detached: true,
      stdio: "ignore",
    },
  );
  child.unref();
}

async function createWallPaneLayout(options) {
  const baseTarget = `${options.sessionName}:0.0`;
  const leadPaneId = await getPaneId(baseTarget);

  if (options.panes.length === 1) {
    await resizeLeadPane(options.sessionName, leadPaneId);
    return [leadPaneId];
  }

  const rightRootId = await splitPane(leadPaneId, "h", options.targetCwd);
  await resizeLeadPane(options.sessionName, leadPaneId);

  const workerPanes = options.panes.slice(1);
  const leftColumnCount = Math.ceil(workerPanes.length / 2);
  const rightColumnCount = workerPanes.length - leftColumnCount;

  const rightLeftTop = rightRootId;
  let rightColumnTop = null;

  if (rightColumnCount > 0) {
    rightColumnTop = await splitPane(rightRootId, "h", options.targetCwd);
  }

  const rightLeftIds = [rightLeftTop];
  let anchor = rightLeftTop;
  for (let index = 1; index < leftColumnCount; index += 1) {
    anchor = await splitPane(anchor, "v", options.targetCwd);
    rightLeftIds.push(anchor);
  }

  const rightRightIds = [];
  if (rightColumnTop) {
    rightRightIds.push(rightColumnTop);
    anchor = rightColumnTop;
    for (let index = 1; index < rightColumnCount; index += 1) {
      anchor = await splitPane(anchor, "v", options.targetCwd);
      rightRightIds.push(anchor);
    }
  }

  return [leadPaneId, ...rightLeftIds, ...rightRightIds];
}

async function splitPane(targetPaneId, direction, cwd) {
  const args = ["split-window", `-${direction}`, "-t", targetPaneId, "-c", cwd, "-P", "-F", "#{pane_id}"];
  const { stdout } = await runTmux(args);
  return stdout.trim();
}

async function getPaneId(target) {
  const { stdout } = await runTmux(["display-message", "-p", "-t", target, "#{pane_id}"]);
  return stdout.trim();
}

async function resizeLeadPane(sessionName, leadPaneId) {
  const { stdout } = await runTmux(["display-message", "-p", "-t", `${sessionName}:0`, "#{window_width}"]);
  const windowWidth = Number.parseInt(stdout.trim(), 10);
  if (Number.isFinite(windowWidth) && windowWidth > 0) {
    const desiredWidth = Math.max(48, Math.floor(windowWidth * 0.34));
    await runTmux(["resize-pane", "-t", leadPaneId, "-x", String(desiredWidth)]);
  }
}

function buildPaneStyle(agentId) {
  const color = roleColor(agentId);
  return `border-style=fg=${color},active-border-style=fg=${color}`;
}

function roleColor(agentId) {
  if (agentId === "lead") {
    return "colour45";
  }
  if (agentId === "researcher") {
    return "colour39";
  }
  if (agentId === "frontend") {
    return "colour213";
  }
  if (agentId === "backend") {
    return "colour220";
  }
  if (agentId === "tooling") {
    return "colour50";
  }
  if (agentId === "reviewer") {
    return "colour118";
  }
  return "colour244";
}

async function resolvePaneTarget(sessionName, agentId) {
  const { stdout } = await runTmux(["list-panes", "-t", sessionName, "-F", "#{pane_id}\t#{pane_title}"]);
  const lines = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  for (const line of lines) {
    const [paneId, paneTitle] = line.split("\t");
    if (paneTitle?.startsWith(`${agentId} |`)) {
      return paneId;
    }
  }

  throw new Error(`Could not find pane for agent "${agentId}" in session "${sessionName}"`);
}

async function ensureTmuxAvailable() {
  try {
    await runTmux(["-V"]);
  } catch (error) {
    throw new Error("tmux is not installed or not available on PATH");
  }
}

async function ensureSessionMissing(sessionName) {
  const { stdout } = await runTmux(["list-sessions", "-F", "#{session_name}"], { allowFailure: true });
  const names = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  if (names.includes(sessionName)) {
    throw new Error(`tmux session "${sessionName}" already exists`);
  }
}

async function runTmux(args, options = {}) {
  try {
    return await execFileAsync("tmux", args, {
      cwd: options.cwd,
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch (error) {
    if (options.allowFailure) {
      return {
        stdout: error.stdout ?? "",
        stderr: error.stderr ?? "",
      };
    }
    throw error;
  }
}

function defaultSessionName(prefix) {
  const now = new Date();
  const date = now.toISOString().replace(/[-:]/g, "").slice(0, 15).replace("T", "-");
  return `${prefix}-${date}`;
}

function sanitizeSessionName(value) {
  return value.replace(/[^a-zA-Z0-9_-]/g, "-");
}

function sh(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}
