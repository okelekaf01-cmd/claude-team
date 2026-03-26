#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";

const args = parseArgs(process.argv.slice(2));
const COLOR = process.stdout.isTTY;
const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  gray: "\x1b[90m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
  white: "\x1b[37m",
};

if (args.watch) {
  await watchLoop();
} else {
  await renderOnce();
}

async function watchLoop() {
  if (process.stdout.isTTY) {
    process.stdout.write("\x1b[?25l");
  }

  const cleanup = () => {
    if (process.stdout.isTTY) {
      process.stdout.write("\x1b[?25h");
    }
    process.exit(0);
  };

  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);

  while (true) {
    await renderOnce();
    await sleep(900);
  }
}

async function renderOnce() {
  const snapshot = await loadSnapshot(args.teamHome);
  const width = process.stdout.columns || 100;
  const lines = renderSnapshot(snapshot, width);

  if (process.stdout.isTTY) {
    process.stdout.write("\x1b[H\x1b[2J");
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

async function loadSnapshot(teamHome) {
  const monitorDir = path.join(teamHome, ".tide", "monitor");
  const currentPath = path.join(monitorDir, "current-session.json");
  const configPath = path.join(teamHome, "tide.config.json");

  try {
    const [current, config] = await Promise.all([
      fs.readFile(currentPath, "utf8").then((value) => JSON.parse(value)),
      fs.readFile(configPath, "utf8").then((value) => JSON.parse(value)).catch(() => null),
    ]);
    const logText = await fs.readFile(current.logPath, "utf8");
    const events = logText
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line));

    return {
      ready: true,
      current,
      config,
      events,
    };
  } catch {
    return {
      ready: false,
      current: null,
      config: null,
      events: [],
    };
  }
}

function renderSnapshot(snapshot, width) {
  if (!snapshot.ready) {
    return [
      center(style("Agent Team Monitor", "bold"), width),
      "",
      "Waiting for a Claude boss session to emit hook events...",
    ];
  }

  const cockpit = buildCockpit(snapshot);
  const leftWidth = width >= 86 ? Math.floor(width * 0.54) : width;
  const rightWidth = width >= 86 ? width - leftWidth - 2 : width;
  const header = [
    center(style("Agent Team Cockpit", "bold"), width),
    truncate(
      `Stream ${snapshot.current.streamId ?? "-"}  Session ${snapshot.current.latestSessionId ?? snapshot.current.sessionId ?? "-"}  Target ${snapshot.current.targetCwd}`,
      width,
    ),
    truncate(`Updated ${formatTime(snapshot.current.updatedAt)}  Log ${snapshot.current.logPath}`, width),
    "",
  ];

  if (width < 86) {
    return [
      ...header,
      ...createSection("Roster", renderRoster(cockpit, width - 4), width),
      "",
      ...createSection("Files + Commands", renderActivity(cockpit, width - 4), width),
      "",
      ...createSection("Event Stream", renderEvents(cockpit, width - 4), width),
    ];
  }

  const left = [
    ...createSection("Roster", renderRoster(cockpit, leftWidth - 4), leftWidth),
    "",
    ...createSection("Files + Commands", renderActivity(cockpit, leftWidth - 4), leftWidth),
  ];
  const right = createSection("Event Stream", renderEvents(cockpit, rightWidth - 4), rightWidth);

  return [...header, ...mergeColumns([left, right], 2)];
}

function buildCockpit(snapshot) {
  const agents = buildAgentRoster(snapshot.config);
  const lanes = (snapshot.config?.lanes ?? []).map((lane) => lane.id);
  const statusByAgent = new Map(agents.map((agent) => [agent.id, initialAgentStatus(agent)]));
  const recentFiles = [];
  const recentCommands = [];

  for (const event of snapshot.events) {
    const actor = event.actorName ?? "boss";
    const target = event.targetAgentName ?? null;

    updateAgentStatus(statusByAgent, actor, event, false);
    if (target) {
      updateAgentStatus(statusByAgent, target, event, true);
    }

    if (event.toolInput?.file) {
      pushUnique(recentFiles, {
        agentId: actor,
        file: event.toolInput.file,
        at: event.ts,
      });
    }

    if (event.toolInput?.command) {
      pushUnique(recentCommands, {
        agentId: actor,
        command: event.toolInput.command,
        at: event.ts,
      });
    }
  }

  const grouped = new Map();
  for (const lane of lanes) {
    grouped.set(lane, []);
  }

  for (const agent of statusByAgent.values()) {
    const laneId = agent.lane ?? "ungrouped";
    if (!grouped.has(laneId)) {
      grouped.set(laneId, []);
    }
    grouped.get(laneId).push(agent);
  }

  for (const entry of grouped.values()) {
    entry.sort((a, b) => {
      if (a.active !== b.active) {
        return a.active ? -1 : 1;
      }
      return a.name.localeCompare(b.name);
    });
  }

  return {
    grouped,
    recentFiles: recentFiles.slice(0, 6),
    recentCommands: recentCommands.slice(0, 5),
    events: snapshot.events.slice(-14).reverse(),
  };
}

function buildAgentRoster(config) {
  const leadId = config?.orchestration?.plannerAgentId ?? "lead";
  const agents = config?.agents ?? [];

  const lead = agents.find((agent) => agent.id === leadId);
  const others = agents.filter((agent) => agent.id !== leadId);
  return [lead, ...others].filter(Boolean);
}

function initialAgentStatus(agent) {
  return {
    id: agent.id,
    name: agent.name,
    role: agent.role,
    lane: agent.lane,
    active: false,
    state: "idle",
    detail: agent.brief || agent.task || "standing by",
    lastEventAt: null,
    lastTool: null,
    lastFile: null,
    lastCommand: null,
  };
}

function updateAgentStatus(statusByAgent, agentId, event, targetOnly) {
  const status = statusByAgent.get(agentId);
  if (!status) {
    return;
  }

  status.lastEventAt = event.ts;
  status.lastTool = event.toolName ?? status.lastTool;
  if (event.toolInput?.file) {
    status.lastFile = event.toolInput.file;
  }
  if (event.toolInput?.command) {
    status.lastCommand = event.toolInput.command;
  }

  if (targetOnly) {
    if (event.hookEvent === "SubagentStart" || (event.toolName === "Agent" && event.hookEvent === "PreToolUse")) {
      status.active = true;
      status.state = "active";
      status.detail = event.summary;
      return;
    }
    if (event.hookEvent === "SubagentStop" || (event.toolName === "Agent" && event.hookEvent === "PostToolUse")) {
      status.active = false;
      status.state = "done";
      status.detail = event.summary;
      return;
    }
  }

  if (event.hookEvent === "Stop") {
    status.active = false;
    status.state = "idle";
    status.detail = event.summary;
    return;
  }

  if (event.hookEvent === "Notification") {
    status.detail = event.summary;
    return;
  }

  if (event.toolName === "Agent" && event.actorName === "boss") {
    status.active = true;
    status.state = "delegating";
    status.detail = event.summary;
    return;
  }

  status.active = true;
  status.state = event.toolName ? event.toolName.toLowerCase() : event.hookEvent.toLowerCase();
  status.detail = event.summary;
}

function renderRoster(cockpit, width) {
  const lines = [];

  for (const [laneId, agents] of cockpit.grouped.entries()) {
    if (agents.length === 0) {
      continue;
    }

    lines.push(style(laneLabel(laneId), laneColor(laneId)));

    for (const agent of agents) {
      const marker = agent.active ? style("*", "green") : style("-", "gray");
      const state = style(padPlain(agent.state, 10), agent.active ? "green" : "gray");
      const name = style(padPlain(agent.name, 11), agent.active ? "bold" : "white");
      const detail = truncatePlain(agent.detail, Math.max(12, width - 27));
      lines.push(`${marker} ${name} ${state} ${detail}`);

      const subparts = [];
      if (agent.lastFile) {
        subparts.push(`file ${truncatePlain(agent.lastFile, Math.max(8, width - 18))}`);
      }
      if (agent.lastCommand) {
        subparts.push(`cmd ${truncatePlain(agent.lastCommand, Math.max(8, width - 17))}`);
      }
      if (subparts.length > 0) {
        lines.push(`  ${style(subparts.join("  "), "gray")}`);
      }
    }

    lines.push("");
  }

  return lines.length > 0 ? lines.slice(0, -1) : ["No agent activity yet"];
}

function renderActivity(cockpit, width) {
  const lines = [];
  lines.push(style("Recent files", "bold"));
  if (cockpit.recentFiles.length === 0) {
    lines.push(style("No file activity yet", "gray"));
  } else {
    for (const entry of cockpit.recentFiles) {
      lines.push(truncate(`${style(`[${entry.agentId}]`, agentColor(entry.agentId))} ${entry.file}`, width));
    }
  }

  lines.push("");
  lines.push(style("Recent commands", "bold"));
  if (cockpit.recentCommands.length === 0) {
    lines.push(style("No shell activity yet", "gray"));
  } else {
    for (const entry of cockpit.recentCommands) {
      lines.push(truncate(`${style(`[${entry.agentId}]`, agentColor(entry.agentId))} ${entry.command}`, width));
    }
  }

  return lines;
}

function renderEvents(cockpit, width) {
  return cockpit.events.map((event) => {
    const lane = event.actorName === "boss" ? "boss" : event.actorName ?? "boss";
    const laneTag = style(`[${lane}]`, agentColor(lane));
    const toolTag = style(padPlain(event.toolName ?? "-", 10), toolColor(event.toolName));
    const body = truncatePlain(event.summary, Math.max(16, width - 31));
    return `${style(formatTime(event.ts), "gray")} ${laneTag} ${toolTag} ${body}`;
  });
}

function createSection(title, contentLines, width) {
  const header = `+ ${title} ${"-".repeat(Math.max(0, width - title.length - 4))}+`;
  const body = contentLines.map((line) => `| ${padAnsi(line, Math.max(0, width - 4))} |`);
  const footer = `+${"-".repeat(Math.max(0, width - 2))}+`;
  return [header, ...body, footer];
}

function mergeColumns(columns, gap) {
  const heights = columns.map((column) => column.length);
  const widths = columns.map((column) => visibleLength(column[0] ?? ""));
  const rows = [];
  const maxHeight = Math.max(...heights);

  for (let index = 0; index < maxHeight; index += 1) {
    const row = columns
      .map((column, columnIndex) => padAnsi(column[index] ?? "", widths[columnIndex]))
      .join(" ".repeat(gap));
    rows.push(row);
  }

  return rows;
}

function laneLabel(laneId) {
  if (laneId === "command") {
    return "Boss lane";
  }
  return `${laneId.toUpperCase()} lane`;
}

function laneColor(laneId) {
  if (laneId === "command") {
    return "cyan";
  }
  if (laneId === "explore") {
    return "blue";
  }
  if (laneId === "build") {
    return "yellow";
  }
  if (laneId === "review") {
    return "magenta";
  }
  return "white";
}

function agentColor(agentId) {
  if (agentId === "boss" || agentId === "lead") {
    return "cyan";
  }
  if (agentId === "researcher") {
    return "blue";
  }
  if (agentId === "frontend") {
    return "magenta";
  }
  if (agentId === "backend") {
    return "yellow";
  }
  if (agentId === "tooling") {
    return "green";
  }
  if (agentId === "reviewer") {
    return "red";
  }
  return "white";
}

function toolColor(toolName) {
  if (toolName === "Agent") {
    return "cyan";
  }
  if (toolName === "Bash") {
    return "yellow";
  }
  if (toolName === "Read" || toolName === "Glob" || toolName === "Grep" || toolName === "LS") {
    return "blue";
  }
  if (toolName === "Write" || toolName === "Edit" || toolName === "MultiEdit") {
    return "green";
  }
  return "gray";
}

function pushUnique(items, entry) {
  const key = entry.file ?? entry.command ?? "";
  if (items.some((item) => (item.file ?? item.command) === key)) {
    return;
  }
  items.unshift(entry);
}

function parseArgs(argv) {
  const parsed = {
    teamHome: process.cwd(),
    watch: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--team-home") {
      parsed.teamHome = path.resolve(argv[index + 1] ?? process.cwd());
      index += 1;
      continue;
    }
    if (token === "--watch") {
      parsed.watch = true;
    }
  }

  return parsed;
}

function formatTime(value) {
  return new Date(value).toLocaleTimeString("en-US", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function center(text, width) {
  const visible = visibleLength(text);
  const left = Math.max(0, Math.floor((width - visible) / 2));
  return `${" ".repeat(left)}${text}`;
}

function truncate(text, width) {
  const plain = stripAnsi(text);
  if (plain.length <= width) {
    return text;
  }
  return `${plain.slice(0, Math.max(0, width - 3))}...`;
}

function truncatePlain(text, width) {
  const value = String(text ?? "");
  if (value.length <= width) {
    return value;
  }
  return `${value.slice(0, Math.max(0, width - 3))}...`;
}

function padPlain(text, width) {
  return truncatePlain(text, width).padEnd(width, " ");
}

function padAnsi(text, width) {
  const visible = visibleLength(text);
  if (visible >= width) {
    return truncate(text, width);
  }
  return `${text}${" ".repeat(width - visible)}`;
}

function visibleLength(text) {
  return stripAnsi(text).length;
}

function stripAnsi(text) {
  return String(text ?? "").replace(/\x1b\[[0-9;]*m/g, "");
}

function style(text, kind) {
  if (!COLOR) {
    return String(text);
  }

  const code = ANSI[kind] ?? "";
  return code ? `${code}${text}${ANSI.reset}` : String(text);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
