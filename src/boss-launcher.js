import fs from "node:fs/promises";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

import { buildSessionAgents } from "./agents-json.js";
import { ensureProjectSubagents } from "./subagent-files.js";

const execFileAsync = promisify(execFile);

export async function prepareBossMode(options) {
  const sessionRoot = await createBossArtifactsDir(options.cwd, options.config);
  const subagents = await ensureProjectSubagents({
    cwd: options.cwd,
    config: options.config,
  });

  const kickoffPrompt = buildKickoffPrompt({
    config: options.config,
    cwd: options.cwd,
    goal: options.goal,
    subagents: subagents.subagents,
    targetCwd: options.targetCwd,
  });

  const kickoffPath = path.join(sessionRoot, "kickoff-prompt.txt");
  await fs.writeFile(kickoffPath, kickoffPrompt, "utf8");
  await fs.writeFile(
    path.join(sessionRoot, "boss-session.json"),
    JSON.stringify(
      {
        goal: options.goal || "",
        targetCwd: options.targetCwd ? path.relative(options.cwd, options.targetCwd) : ".",
        subagentsDir: path.relative(options.cwd, subagents.subagentsDir),
        kickoffPath: path.relative(options.cwd, kickoffPath),
        subagents: subagents.subagents.map((agent) => ({
          id: agent.id,
          role: agent.role,
          lane: agent.lane,
        })),
      },
      null,
      2,
    ),
    "utf8",
  );

  return {
    sessionRoot,
    kickoffPrompt,
    kickoffPath,
    subagentsDir: subagents.subagentsDir,
    subagents: subagents.subagents,
  };
}

export async function launchBossMode(options) {
  const prepared = await prepareBossLaunch(options);

  await new Promise((resolve, reject) => {
    const child = spawn(prepared.provider.command ?? "claude", prepared.args, {
      cwd: prepared.targetCwd,
      stdio: "inherit",
    });

    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`Boss session exited with code ${code}`));
    });
  });

  return prepared;
}

export async function launchBossSplit(options) {
  const prepared = await prepareBossLaunch(options);
  const sessionName = options.sessionName || defaultSplitSessionName();
  const bossScriptPath = await writeBossPaneScript(prepared);
  const monitorScriptPath = await writeMonitorPaneScript(options.cwd, prepared.sessionRoot);

  await ensureTmuxAvailable();
  await runTmux(["new-session", "-d", "-s", sessionName, "-n", "boss", "-c", prepared.targetCwd, bossScriptPath]);
  await runTmux(["split-window", "-h", "-t", `${sessionName}:0`, "-c", options.cwd, monitorScriptPath]);
  await runTmux(["select-layout", "-t", `${sessionName}:0`, "main-vertical"]);
  await runTmux(["resize-pane", "-t", `${sessionName}:0.0`, "-x", "70%"]);
  await runTmux(["select-pane", "-t", `${sessionName}:0.0`, "-T", "boss"]);
  await runTmux(["select-pane", "-t", `${sessionName}:0.1`, "-T", "agent-team"]);
  await runTmux(["set-option", "-t", sessionName, "mouse", "on"]);
  await runTmux(["set-option", "-t", sessionName, "pane-border-status", "top"]);

  if (options.attach ?? true) {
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

  return {
    sessionName,
    sessionRoot: prepared.sessionRoot,
    targetCwd: prepared.targetCwd,
  };
}

async function prepareBossLaunch(options) {
  const prepared = await prepareBossMode(options);
  const providerName = options.providerName ?? options.config.boss?.defaultProvider ?? "claudeBoss";
  const provider = options.config.providers?.[providerName];
  const targetCwd = options.targetCwd ?? options.cwd;

  if (!provider || provider.type !== "claude") {
    throw new Error("Boss mode currently supports Claude providers only");
  }

  const runtimeSettingsPath = await writeRuntimeSettings({
    cwd: options.cwd,
    targetCwd,
    sessionRoot: prepared.sessionRoot,
  });

  const args = [];
  if (provider.model) {
    args.push("--model", provider.model);
  }
  if (provider.effort) {
    args.push("--effort", provider.effort);
  }
  if (provider.permissionMode) {
    args.push("--permission-mode", provider.permissionMode);
  }
  if (provider.appendSystemPrompt) {
    args.push("--append-system-prompt", provider.appendSystemPrompt);
  }
  args.push("--settings", runtimeSettingsPath);
  if (targetCwd !== options.cwd) {
    args.push("--agents", JSON.stringify(buildSessionAgents(options.config)));
  }
  args.push("--add-dir", targetCwd);
  args.push("-n", "lead");
  args.push(prepared.kickoffPrompt);

  return {
    ...prepared,
    provider,
    providerName,
    targetCwd,
    args,
    runtimeSettingsPath,
  };
}

function buildKickoffPrompt(options) {
  const roster = options.subagents
    .map((agent) => `- ${agent.id}: ${agent.role}. ${agent.brief || agent.task}`)
    .join("\n");

  return [
    "You are the lead orchestrator for this repository.",
    options.targetCwd && options.targetCwd !== options.cwd
      ? "Custom subagents are attached to this session and should be used proactively when their specialties match the work."
      : "Project subagents are already installed in .claude/agents and should be used proactively when their specialties match the work.",
    "",
    "Available subagents:",
    roster,
    "",
    "Operating rules:",
    "- Use subagents proactively instead of doing all exploration yourself.",
    "- Delegate in parallel when tasks are independent.",
    "- Keep your own context light by asking subagents for focused summaries.",
    "- After subagents return, synthesize their findings into a crisp operator-facing answer.",
    "- If code changes are needed, break the work into the smallest safe slice before editing.",
    "",
    options.goal ? `Current operator goal: ${options.goal}` : "No fixed goal yet. Wait for the operator and then delegate early.",
    "",
    "Start by briefly acknowledging the available team and deciding which subagent or subagents should work first.",
  ].join("\n");
}

async function createBossArtifactsDir(cwd, config) {
  const root = path.join(cwd, config.boss?.artifactDir ?? ".tide/boss");
  const timestamp = new Date().toISOString().replaceAll(":", "-");
  const dir = path.join(root, timestamp);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

async function writeRuntimeSettings(options) {
  const baseSettingsPath = path.join(options.cwd, ".claude", "settings.local.json");
  const baseSettings = JSON.parse(await fs.readFile(baseSettingsPath, "utf8"));
  const hookCommand = `node ${shellQuote(path.join(options.cwd, "src/claude-hook-log.js"))} --team-home ${shellQuote(
    options.cwd,
  )} --session-root ${shellQuote(options.sessionRoot)} --target-cwd ${shellQuote(options.targetCwd)}`;

  const hooks = {
    SessionStart: [{ hooks: [{ type: "command", command: hookCommand }] }],
    UserPromptSubmit: [{ hooks: [{ type: "command", command: hookCommand }] }],
    Notification: [{ hooks: [{ type: "command", command: hookCommand }] }],
    Stop: [{ hooks: [{ type: "command", command: hookCommand }] }],
    SubagentStart: [{ hooks: [{ type: "command", command: hookCommand }] }],
    SubagentStop: [{ hooks: [{ type: "command", command: hookCommand }] }],
    PreToolUse: toolHookEntries(hookCommand),
    PostToolUse: toolHookEntries(hookCommand),
  };

  const mergedSettings = {
    ...baseSettings,
    hooks,
  };

  const runtimeSettingsPath = path.join(options.sessionRoot, "runtime-settings.json");
  await fs.writeFile(runtimeSettingsPath, JSON.stringify(mergedSettings, null, 2), "utf8");
  return runtimeSettingsPath;
}

async function ensureTmuxAvailable() {
  try {
    await execFileAsync("tmux", ["-V"]);
  } catch {
    throw new Error("tmux is not installed or not available on PATH");
  }
}

async function runTmux(args) {
  await execFileAsync("tmux", args, {
    maxBuffer: 8 * 1024 * 1024,
  });
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

function defaultSplitSessionName() {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15).replace("T", "-");
  return `claude-team-${stamp}`;
}

function toolHookEntries(command) {
  return ["Agent", "Bash", "Read", "Write", "Edit", "MultiEdit", "Glob", "Grep", "LS", "TodoWrite", "WebFetch", "WebSearch"].map(
    (matcher) => ({
      matcher,
      hooks: [{ type: "command", command }],
    }),
  );
}

async function writeBossPaneScript(prepared) {
  const scriptPath = path.join(prepared.sessionRoot, "run-boss-pane.sh");
  const content = [
    "#!/bin/zsh",
    "set -e",
    `cd ${shellQuote(prepared.targetCwd)}`,
    `exec ${[prepared.provider.command ?? "claude", ...prepared.args].map(shellQuote).join(" ")}`,
    "",
  ].join("\n");
  await fs.writeFile(scriptPath, content, "utf8");
  await fs.chmod(scriptPath, 0o755);
  return scriptPath;
}

async function writeMonitorPaneScript(teamHome, sessionRoot) {
  const scriptPath = path.join(sessionRoot, "run-monitor-pane.sh");
  const content = [
    "#!/bin/zsh",
    "set -e",
    `cd ${shellQuote(teamHome)}`,
    `exec node ${shellQuote(path.join(teamHome, "src/monitor.js"))} --team-home ${shellQuote(teamHome)} --watch`,
    "",
  ].join("\n");
  await fs.writeFile(scriptPath, content, "utf8");
  await fs.chmod(scriptPath, 0o755);
  return scriptPath;
}
