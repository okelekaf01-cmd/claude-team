import path from "node:path";

export function renderDashboard(snapshot, options = {}) {
  const width = Math.max(options.width ?? 120, 84);
  const configLabel = path.basename(snapshot.config.path ?? "tide.config.json");
  const lines = [];

  lines.push(center(`${snapshot.config.title} :: ${snapshot.config.teamName}`, width));
  lines.push(center(snapshot.config.mission, width));
  lines.push(
    padRight(
      `Tick ${String(snapshot.tick).padStart(3, "0")}  Clock ${formatClock(snapshot.now)}  Mode ${
        snapshot.paused ? "PAUSED" : "LIVE"
      }  Config ${configLabel}`,
      width,
    ),
  );
  lines.push("");

  const metrics = [
    {
      title: "ACTIVE AGENTS",
      value: `${snapshot.metrics.activeAgents}/${snapshot.agents.length}`,
      detail: `${snapshot.tasks.filter((task) => task.status === "running").length} tasks currently running`,
    },
    {
      title: "QUEUE DEPTH",
      value: `${snapshot.metrics.queueDepth}`,
      detail: `${snapshot.tasks.length - snapshot.metrics.completed} tasks still in motion`,
    },
    {
      title: "HANDOFFS",
      value: `${snapshot.metrics.handoffs}`,
      detail: `${snapshot.metrics.releases} release packages completed`,
    },
    {
      title: "CONFIDENCE",
      value: `${Math.round(snapshot.metrics.confidence * 100)}%`,
      detail: `${snapshot.agents.filter((agent) => agent.status === "waiting").length} agents waiting on a handoff`,
    },
  ];

  const metricBoxes = metrics.map((metric) =>
    createBox(metric.title, [padRight(metric.value, 14), metric.detail], Math.max(24, Math.floor((width - 6) / 4))),
  );
  lines.push(...fitBoxes(metricBoxes, width, 2));
  lines.push("");

  lines.push(...createBox("TOPOLOGY", renderTopology(snapshot, width - 4), width));
  lines.push("");

  if (width >= 112) {
    const leftWidth = Math.floor((width - 2) * 0.58);
    const rightWidth = width - leftWidth - 2;
    const leftBox = createBox("AGENTS", renderAgents(snapshot, leftWidth - 4), leftWidth);
    const rightBox = createBox("LANES + TASKS", renderWork(snapshot, rightWidth - 4), rightWidth);
    lines.push(...mergeColumns([leftBox, rightBox], 2));
  } else {
    lines.push(...createBox("AGENTS", renderAgents(snapshot, width - 4), width));
    lines.push("");
    lines.push(...createBox("LANES + TASKS", renderWork(snapshot, width - 4), width));
  }

  lines.push("");
  lines.push(...createBox("EVENTS", renderEvents(snapshot, width - 4), width));
  lines.push("");
  lines.push(
    padRight(
      "Keys: q quit | space pause | r reset simulation | l reload tide.config.json | snapshot: npm run snapshot",
      width,
    ),
  );

  return lines.join("\n");
}

function renderTopology(snapshot, width) {
  const laneNames = snapshot.config.lanes.map((lane) => `${lane.label.toUpperCase()}: ${agentsForLane(snapshot, lane.id)}`);
  const edgeLines = snapshot.config.handoffs.map(([source, target]) => {
    return `${labelFor(snapshot, source)} -> ${labelFor(snapshot, target)}`;
  });

  return [
    ...laneNames.map((line) => truncate(line, width)),
    "",
    ...edgeLines.map((line) => truncate(line, width)),
  ];
}

function renderAgents(snapshot, width) {
  const header =
    padRight("AGENT", 12) +
    " " +
    padRight("ROLE", 12) +
    " " +
    padRight("STATE", 13) +
    " " +
    padRight("LOAD", 6) +
    " " +
    padRight("RTT", 7) +
    " " +
    padRight("TASK", Math.max(18, width - 57));

  const lines = [truncate(header, width), repeat("-", Math.min(width, header.length))];

  for (const agent of snapshot.agents) {
    const line =
      padRight(agent.name, 12) +
      " " +
      padRight(agent.role, 12) +
      " " +
      padRight(agent.status, 13) +
      " " +
      padRight(`${Math.round(agent.load * 100)}%`, 6) +
      " " +
      padRight(`${agent.latencyMs}ms`, 7) +
      " " +
      padRight(agent.task, Math.max(18, width - 57));
    lines.push(truncate(line, width));
  }

  return lines;
}

function renderWork(snapshot, width) {
  const lines = [];

  for (const lane of snapshot.config.lanes) {
    const laneTasks = snapshot.tasks.filter((task) => task.lane === lane.id);
    const completed = laneTasks.filter((task) => task.status === "done").length;
    const running = laneTasks.filter((task) => task.status === "running").length;
    const average =
      laneTasks.reduce((total, task) => total + task.progress, 0) / Math.max(1, laneTasks.length);
    lines.push(
      truncate(
        `${padRight(lane.label.toUpperCase(), 10)} ${renderBar(average, 18)} ${running} active / ${completed} done / ${
          laneTasks.length
        } total`,
        width,
      ),
    );
  }

  lines.push("");
  lines.push(truncate("TOP TASKS", width));
  lines.push(truncate(repeat("-", Math.min(width, 48)), width));

  for (const task of orderTasks(snapshot.tasks).slice(0, 6)) {
    const label = `${padRight(task.owner, 10)} ${padRight(task.status, 8)} ${padRight(
      `${Math.round(task.progress * 100)}%`,
      5,
    )} ${task.title} [${task.branch}]`;
    lines.push(truncate(label, width));
  }

  return lines;
}

function renderEvents(snapshot, width) {
  return snapshot.events
    .slice()
    .reverse()
    .map((event) => truncate(`${formatClock(event.at)}  ${event.message}`, width));
}

function orderTasks(tasks) {
  const priorityOrder = {
    high: 0,
    medium: 1,
    low: 2,
  };

  return tasks.slice().sort((left, right) => {
    const leftRank = priorityOrder[left.priority] ?? 9;
    const rightRank = priorityOrder[right.priority] ?? 9;
    if (leftRank !== rightRank) {
      return leftRank - rightRank;
    }
    return right.progress - left.progress;
  });
}

function createBox(title, contentLines, width) {
  const safeWidth = Math.max(width, title.length + 6);
  const topLabel = ` ${title} `;
  const top = `+${topLabel}${repeat("-", safeWidth - topLabel.length - 2)}+`;
  const body = contentLines.map((line) => `| ${padRight(truncate(line, safeWidth - 4), safeWidth - 4)} |`);
  const bottom = `+${repeat("-", safeWidth - 2)}+`;
  return [top, ...body, bottom];
}

function fitBoxes(boxes, totalWidth, gap) {
  const rows = [];
  let current = [];
  let width = 0;

  for (const box of boxes) {
    const boxWidth = box[0].length;
    if (current.length > 0 && width + gap + boxWidth > totalWidth) {
      rows.push(...mergeColumns(current, gap));
      current = [box];
      width = boxWidth;
      continue;
    }
    current.push(box);
    width += current.length === 1 ? boxWidth : gap + boxWidth;
  }

  if (current.length > 0) {
    rows.push(...mergeColumns(current, gap));
  }

  return rows;
}

function mergeColumns(columns, gap) {
  const height = Math.max(...columns.map((column) => column.length));
  const widths = columns.map((column) => column[0].length);
  const lines = [];

  for (let row = 0; row < height; row += 1) {
    const line = columns
      .map((column, index) => padRight(column[row] ?? "", widths[index]))
      .join(repeat(" ", gap));
    lines.push(line);
  }

  return lines;
}

function agentsForLane(snapshot, laneId) {
  return snapshot.agents
    .filter((agent) => agent.lane === laneId)
    .map((agent) => agent.name)
    .join(", ");
}

function labelFor(snapshot, agentId) {
  return snapshot.agents.find((agent) => agent.id === agentId)?.name ?? agentId;
}

function renderBar(value, width) {
  const filled = Math.round(clamp(value, 0, 1) * width);
  return `[${repeat("#", filled)}${repeat(".", Math.max(0, width - filled))}]`;
}

function truncate(value, width) {
  if (value.length <= width) {
    return value;
  }
  if (width <= 3) {
    return value.slice(0, width);
  }
  return `${value.slice(0, width - 3)}...`;
}

function padRight(value, width) {
  const truncated = truncate(String(value), width);
  return truncated.padEnd(width, " ");
}

function repeat(value, count) {
  return value.repeat(Math.max(0, count));
}

function center(value, width) {
  const text = truncate(value, width);
  const left = Math.max(0, Math.floor((width - text.length) / 2));
  return `${repeat(" ", left)}${text}`;
}

function formatClock(dateLike) {
  const date = new Date(dateLike);
  return date.toLocaleTimeString("en-US", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}
