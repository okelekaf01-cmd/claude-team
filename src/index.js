#!/usr/bin/env node

import path from "node:path";
import process from "node:process";
import readline from "node:readline";

import { launchBossMode, launchBossSplit, prepareBossMode } from "./boss-launcher.js";
import { loadConfig } from "./load-config.js";
import { renderDashboard } from "./render.js";
import { createSimulator } from "./simulator.js";
import { runTeam } from "./team-runner.js";
import { dispatchToTmuxPane, launchTmuxTeam } from "./tmux-launcher.js";

const cwd = process.cwd();
const args = parseArgs(process.argv.slice(2));

let loaded = await loadConfig(cwd, args.configPath);
loaded.data.path = loaded.path;

let simulator = createSimulator(loaded.data);
let paused = false;
let timer;
let cleanedUp = false;

if (args.command === "boss") {
  await startBossRun();
  process.exit(0);
}

if (args.command === "team") {
  await startTeamRun();
  process.exit(0);
}

if (args.command === "tmux") {
  await startTmuxRun();
  process.exit(0);
}

if (args.command === "wall") {
  await startTmuxRun();
  process.exit(0);
}

if (args.command === "dispatch") {
  await startDispatch();
  process.exit(0);
}

if (args.snapshot) {
  process.stdout.write(`${renderDashboard(simulator.getState(), { width: args.width ?? 120 })}\n`);
  process.exit(0);
}

startInteractive();

async function startTeamRun() {
  if (!args.goal) {
    process.stderr.write(
      "Usage: node src/index.js team --goal \"your operator objective\" [--provider mock|claude]\n",
    );
    process.exit(1);
  }

  const abortController = new AbortController();
  let latestState;

  const interactive = process.stdout.isTTY;
  if (interactive) {
    process.stdout.write("\x1b[?25l");
    process.on("SIGINT", () => {
      abortController.abort();
      process.stdout.write("\x1b[2J\x1b[H\x1b[?25h");
      process.exit(130);
    });
  }

  try {
    const result = await runTeam({
      config: loaded.data,
      cwd,
      goal: args.goal,
      providerName: args.providerName,
      signal: abortController.signal,
      onUpdate(state) {
        latestState = state;
        if (interactive) {
          process.stdout.write("\x1b[H\x1b[2J");
          process.stdout.write(
            renderDashboard(state, {
              width: process.stdout.columns || args.width || 120,
            }),
          );
        }
      },
    });

    if (interactive) {
      process.stdout.write("\x1b[?25h\n");
    }

    process.stdout.write(`\nTeam run complete.\n`);
    process.stdout.write(`Goal: ${args.goal}\n`);
    process.stdout.write(`Provider: ${args.providerName ?? loaded.data.orchestration.defaultProvider}\n`);
    process.stdout.write(`Artifacts: ${path.relative(cwd, result.artifactsDir)}\n\n`);
    process.stdout.write(`${result.review}\n`);
  } catch (error) {
    if (interactive) {
      process.stdout.write("\x1b[?25h\n");
    }
    process.stderr.write(`Team run failed: ${error.message}\n`);
    if (latestState) {
      process.stderr.write(`Last artifacts directory: ${latestState.artifactsDir ?? "not created"}\n`);
    }
    process.exit(1);
  }
}

async function startBossRun() {
  try {
    if (args.prepareOnly) {
      const prepared = await prepareBossMode({
        config: loaded.data,
        cwd,
        goal: args.goal,
        targetCwd: args.targetPath,
      });
      process.stdout.write(`Boss mode prepared.\n`);
      process.stdout.write(`Subagents: ${path.relative(cwd, prepared.subagentsDir)}\n`);
      process.stdout.write(`Kickoff: ${path.relative(cwd, prepared.kickoffPath)}\n`);
      if (args.targetPath) {
        process.stdout.write(`Target: ${args.targetPath}\n`);
      }
      return;
    }

    if (args.splitView) {
      const result = await launchBossSplit({
        config: loaded.data,
        cwd,
        goal: args.goal,
        providerName: args.providerName,
        targetCwd: args.targetPath,
        attach: args.attach ?? true,
        sessionName: args.sessionName,
      });
      if (args.attach === false) {
        process.stdout.write(`Split session: ${result.sessionName}\n`);
        process.stdout.write(`Target: ${result.targetCwd}\n`);
      }
      return;
    }

    await launchBossMode({
      config: loaded.data,
      cwd,
      goal: args.goal,
      providerName: args.providerName,
      targetCwd: args.targetPath,
    });
  } catch (error) {
    process.stderr.write(`boss launch failed: ${error.message}\n`);
    process.exit(1);
  }
}

async function startTmuxRun() {
  const attach = args.attach ?? (process.stdout.isTTY && loaded.data.tmux.attachByDefault);
  const goal = args.goal || "Open the agent team and wait for operator instructions.";

  try {
    const result = await launchTmuxTeam({
      config: loaded.data,
      cwd,
      goal,
      providerName: args.providerName,
      sessionName: args.sessionName,
      attach,
      targetCwd: args.targetPath,
    });

    process.stdout.write(`Session: ${result.sessionName}\n`);
    process.stdout.write(`Session files: ${path.relative(cwd, result.sessionDir)}\n`);
    process.stdout.write(`Attach: ${result.attachCommand}\n`);
    process.stdout.write(`Panes: ${result.panes.map((pane) => pane.agentId).join(", ")}\n`);
  } catch (error) {
    process.stderr.write(`tmux launch failed: ${error.message}\n`);
    if (String(error.message).includes("tmux is not installed")) {
      process.stderr.write(`Install hint: brew install tmux\n`);
    }
    process.exit(1);
  }
}

async function startDispatch() {
  if (!args.sessionName || !args.agentId || !args.message) {
    process.stderr.write(
      "Usage: node src/index.js dispatch --session <session> --agent <agent-id> --message \"follow-up instructions\"\n",
    );
    process.exit(1);
  }

  try {
    const result = await dispatchToTmuxPane({
      sessionName: args.sessionName,
      agentId: args.agentId,
      message: args.message,
    });
    process.stdout.write(`Dispatched to ${args.agentId} via ${result.paneTarget}\n`);
  } catch (error) {
    process.stderr.write(`dispatch failed: ${error.message}\n`);
    process.exit(1);
  }
}

function startInteractive() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stdout.write(
      "Interactive mode needs a TTY. Run `npm run snapshot` for a one-shot render or launch this in a real terminal.\n",
    );
    process.exit(1);
  }

  readline.emitKeypressEvents(process.stdin);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdout.write("\x1b[?25l");

  process.stdin.on("keypress", handleKeypress);
  process.stdout.on("resize", draw);
  process.on("SIGINT", exitCleanly);
  process.on("SIGTERM", exitCleanly);

  timer = setInterval(() => {
    if (!paused) {
      simulator.tick();
    }
    draw();
  }, loaded.data.refreshMs);

  draw();
}

async function handleKeypress(_, key) {
  if (!key) {
    return;
  }

  if (key.ctrl && key.name === "c") {
    exitCleanly();
    return;
  }

  if (key.name === "q") {
    exitCleanly();
    return;
  }

  if (key.name === "space") {
    paused = !paused;
    simulator.getState().paused = paused;
    draw();
    return;
  }

  if (key.name === "r") {
    simulator.reset(loaded.data);
    simulator.getState().paused = paused;
    draw();
    return;
  }

  if (key.name === "l") {
    try {
      loaded = await loadConfig(cwd, args.configPath);
      loaded.data.path = loaded.path;
      simulator = createSimulator(loaded.data);
      simulator.getState().paused = paused;
      clearInterval(timer);
      timer = setInterval(() => {
        if (!paused) {
          simulator.tick();
        }
        draw();
      }, loaded.data.refreshMs);
    } catch (error) {
      process.stdout.write(`\x1b[2K\rFailed to reload config: ${error.message}\n`);
    }
    draw();
  }
}

function draw() {
  const state = simulator.getState();
  state.paused = paused;
  const frame = renderDashboard(state, {
    width: process.stdout.columns || args.width || 120,
  });

  process.stdout.write("\x1b[H\x1b[2J");
  process.stdout.write(frame);
}

function exitCleanly() {
  if (cleanedUp) {
    return;
  }

  cleanedUp = true;

  if (timer) {
    clearInterval(timer);
  }

  if (process.stdin.isTTY) {
    process.stdin.setRawMode(false);
  }
  process.stdout.write("\x1b[2J\x1b[H\x1b[?25h");
  process.exit(0);
}

function parseArgs(argv) {
  const parsed = {
    command: "dashboard",
    snapshot: false,
    width: undefined,
    configPath: undefined,
    goal: "",
    providerName: undefined,
    sessionName: "",
    agentId: "",
    message: "",
    attach: undefined,
    prepareOnly: false,
    targetPath: "",
    splitView: false,
  };

  let index = 0;
  if (argv[0] && !argv[0].startsWith("--")) {
    parsed.command = argv[0];
    index = 1;
  }

  const remainder = [];

  for (; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--snapshot") {
      parsed.snapshot = true;
      continue;
    }
    if (token === "--width") {
      parsed.width = Number(argv[index + 1] ?? 120);
      index += 1;
      continue;
    }
    if (token === "--config") {
      parsed.configPath = path.resolve(cwd, argv[index + 1] ?? "tide.config.json");
      index += 1;
      continue;
    }
    if (token === "--goal") {
      parsed.goal = argv[index + 1] ?? "";
      index += 1;
      continue;
    }
    if (token === "--provider") {
      parsed.providerName = argv[index + 1] ?? undefined;
      index += 1;
      continue;
    }
    if (token === "--session") {
      parsed.sessionName = argv[index + 1] ?? "";
      index += 1;
      continue;
    }
    if (token === "--agent") {
      parsed.agentId = argv[index + 1] ?? "";
      index += 1;
      continue;
    }
    if (token === "--message") {
      parsed.message = argv[index + 1] ?? "";
      index += 1;
      continue;
    }
    if (token === "--attach") {
      parsed.attach = true;
      continue;
    }
    if (token === "--no-attach") {
      parsed.attach = false;
      continue;
    }
    if (token === "--prepare-only") {
      parsed.prepareOnly = true;
      continue;
    }
    if (token === "--split") {
      parsed.splitView = true;
      continue;
    }
    if (token === "--target") {
      parsed.targetPath = path.resolve(argv[index + 1] ?? cwd);
      index += 1;
      continue;
    }
    remainder.push(token);
  }

  if (!parsed.goal && (parsed.command === "team" || parsed.command === "tmux" || parsed.command === "wall" || parsed.command === "boss") && remainder.length > 0) {
    parsed.goal = remainder.join(" ");
  }

  if (!parsed.message && parsed.command === "dispatch" && remainder.length > 0) {
    parsed.message = remainder.join(" ");
  }

  return parsed;
}
