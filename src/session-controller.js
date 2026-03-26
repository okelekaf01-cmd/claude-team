#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const args = parseArgs(process.argv.slice(2));

await fs.mkdir(path.join(args.sessionRoot, "controller"), { recursive: true });
await writeHeartbeat("starting");

while (true) {
  const sessionAlive = await hasTmuxSession(args.sessionName);
  if (!sessionAlive) {
    await writeHeartbeat("stopped");
    process.exit(0);
  }

  try {
    const snapshot = await loadSnapshot(args.sessionRoot);
    await writeBoard(args.sessionRoot, snapshot);
    await writeMemory(args.sessionRoot, snapshot);
    await writeHeartbeat("running");
  } catch (error) {
    await fs.writeFile(
      path.join(args.sessionRoot, "controller", "last-error.txt"),
      `${new Date().toISOString()}\n${error.stack ?? error.message}\n`,
      "utf8",
    );
  }

  await sleep(2500);
}

async function loadSnapshot(sessionRoot) {
  const issuesDir = path.join(sessionRoot, "issues");
  const reportsDir = path.join(sessionRoot, "reports");
  const statusDir = path.join(sessionRoot, "status");
  const inboxDir = path.join(sessionRoot, "inbox");
  const goalPath = path.join(sessionRoot, "goal.md");
  const issueFiles = await listMarkdownFiles(issuesDir);
  const reportFiles = await listMarkdownFiles(reportsDir);
  const statusFiles = await listMarkdownFiles(statusDir);
  const inboxFiles = await listMarkdownFiles(inboxDir);
  const goal = await fs.readFile(goalPath, "utf8").catch(() => "");

  const issues = [];
  for (const filePath of issueFiles) {
    issues.push(await parseIssueFile(filePath));
  }

  const reports = await Promise.all(reportFiles.map((filePath) => parseFreeformFile(filePath)));
  const statuses = await Promise.all(statusFiles.map((filePath) => parseFreeformFile(filePath)));
  const inbox = await Promise.all(inboxFiles.map((filePath) => parseFreeformFile(filePath)));

  return {
    goal,
    issues,
    reports,
    statuses,
    inbox,
  };
}

async function parseIssueFile(filePath) {
  const raw = await fs.readFile(filePath, "utf8");
  const basename = path.basename(filePath, ".md");
  const lines = raw.split("\n");
  const meta = {};

  for (const line of lines.slice(0, 12)) {
    const match = line.match(/^([A-Za-z ]+):\s*(.*)$/);
    if (!match) {
      continue;
    }
    meta[match[1].trim().toLowerCase()] = match[2].trim();
  }

  return {
    filePath,
    basename,
    title: firstHeading(lines) ?? basename,
    owner: meta["suggested owner"] ?? "",
    priority: meta.priority ?? "medium",
    status: normalizeStatus(meta.status ?? "drafted"),
    claimedBy: meta["claimed by"] ?? "",
    blockedBy: meta["blocked by"] ?? "",
    lastUpdated: meta["last updated"] ?? "",
    summary: firstNonMetaParagraph(lines),
  };
}

async function parseFreeformFile(filePath) {
  const raw = await fs.readFile(filePath, "utf8").catch(() => "");
  const lines = raw.split("\n").map((line) => line.trim());
  return {
    filePath,
    name: path.basename(filePath, ".md"),
    text: raw,
    firstLine: lines.find((line) => line && !line.startsWith("#")) ?? "",
    decisions: lines.filter((line) => /^Decision:/i.test(line)),
    questions: lines.filter((line) => /^Question:/i.test(line)),
    blockers: lines.filter((line) => /^Blocker:/i.test(line) || /^Blocked:/i.test(line)),
  };
}

async function writeBoard(sessionRoot, snapshot) {
  const active = snapshot.issues.filter((issue) => ["ready", "claimed", "in_progress", "blocked", "review"].includes(issue.status));
  const done = snapshot.issues.filter((issue) => issue.status === "done");
  const waiting = snapshot.issues.filter((issue) => issue.status === "drafted");

  const lines = [];
  lines.push("# Task Board");
  lines.push("");
  lines.push("## Active");
  lines.push("");
  if (active.length === 0) {
    lines.push("- none");
  } else {
    for (const issue of active) {
      lines.push(`- [ ] ${issue.basename}: ${stripIssuePrefix(issue.title)} | ${issue.status} | owner ${issue.owner || "-"} | claim ${issue.claimedBy || "-"}`);
    }
  }

  lines.push("");
  lines.push("## Done");
  lines.push("");
  if (done.length === 0) {
    lines.push("- none yet");
  } else {
    for (const issue of done) {
      lines.push(`- [x] ${issue.basename}: ${stripIssuePrefix(issue.title)} | owner ${issue.owner || "-"} | claim ${issue.claimedBy || "-"}`);
    }
  }

  lines.push("");
  lines.push("## Waiting / Drafted");
  lines.push("");
  if (waiting.length === 0) {
    lines.push("- none");
  } else {
    for (const issue of waiting) {
      lines.push(`- [ ] ${issue.basename}: ${stripIssuePrefix(issue.title)} | owner ${issue.owner || "-"}`);
    }
  }

  lines.push("");
  lines.push("## Handoff Rules");
  lines.push("");
  lines.push("- one issue should have at most one claimant");
  lines.push("- workers should claim an issue before doing deep work");
  lines.push("- blocked issues should leave a Blocker: line in status or inbox");

  await fs.writeFile(path.join(sessionRoot, "board", "task-board.md"), `${lines.join("\n")}\n`, "utf8");
}

async function writeMemory(sessionRoot, snapshot) {
  const active = snapshot.issues.filter((issue) => ["claimed", "in_progress", "blocked", "review", "ready"].includes(issue.status));
  const done = snapshot.issues.filter((issue) => issue.status === "done");
  const blockers = [
    ...snapshot.statuses.flatMap((item) => item.blockers),
    ...snapshot.inbox.flatMap((item) => item.blockers),
    ...snapshot.issues.filter((issue) => issue.status === "blocked").map((issue) => `Blocked: ${issue.basename} ${issue.summary}`),
  ];
  const decisions = [...snapshot.reports.flatMap((item) => item.decisions), ...snapshot.inbox.flatMap((item) => item.decisions)];
  const questions = [...snapshot.reports.flatMap((item) => item.questions), ...snapshot.inbox.flatMap((item) => item.questions)];

  const memoryLines = [];
  memoryLines.push("# Team Memory");
  memoryLines.push("");
  memoryLines.push(firstGoalLine(snapshot.goal));
  memoryLines.push("");
  memoryLines.push("## Active issues");
  memoryLines.push("");
  if (active.length === 0) {
    memoryLines.push("- none");
  } else {
    for (const issue of active.slice(0, 8)) {
      memoryLines.push(`- ${issue.basename}: ${issue.status} | ${issue.owner || "-"} | ${issue.summary || stripIssuePrefix(issue.title)}`);
    }
  }
  memoryLines.push("");
  memoryLines.push("## Completed issues");
  memoryLines.push("");
  if (done.length === 0) {
    memoryLines.push("- none yet");
  } else {
    for (const issue of done.slice(0, 6)) {
      memoryLines.push(`- ${issue.basename}: ${stripIssuePrefix(issue.title)}`);
    }
  }
  memoryLines.push("");
  memoryLines.push("## Recent report headlines");
  memoryLines.push("");
  for (const report of snapshot.reports.filter((item) => item.firstLine).slice(0, 6)) {
    memoryLines.push(`- ${report.name}: ${report.firstLine}`);
  }
  if (memoryLines[memoryLines.length - 1] === "") {
    memoryLines.push("- none yet");
  }

  await fs.writeFile(path.join(sessionRoot, "memory", "TEAM_MEMORY.md"), `${memoryLines.join("\n")}\n`, "utf8");
  await fs.writeFile(path.join(sessionRoot, "memory", "DECISIONS.md"), renderListDoc("Decisions", decisions, "No decisions recorded yet."), "utf8");
  await fs.writeFile(path.join(sessionRoot, "memory", "OPEN_QUESTIONS.md"), renderListDoc("Open Questions", uniqueLines([...questions, ...blockers]), "No open questions recorded yet."), "utf8");
}

function renderListDoc(title, items, emptyLine) {
  const unique = uniqueLines(items);
  const lines = [`# ${title}`, ""];
  if (unique.length === 0) {
    lines.push(`- ${emptyLine}`);
  } else {
    for (const item of unique) {
      lines.push(`- ${item.replace(/^([A-Za-z]+:\s*)/i, "").trim()}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function firstHeading(lines) {
  const heading = lines.find((line) => line.startsWith("# "));
  return heading ? heading.replace(/^#\s+/, "").trim() : "";
}

function firstNonMetaParagraph(lines) {
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    if (/^[A-Za-z ]+:\s*/.test(trimmed)) {
      continue;
    }
    return trimmed;
  }
  return "";
}

function normalizeStatus(value) {
  const normalized = String(value).trim().toLowerCase();
  if (["drafted", "ready", "claimed", "in_progress", "blocked", "review", "done"].includes(normalized)) {
    return normalized;
  }
  return "drafted";
}

function stripIssuePrefix(value) {
  return String(value).replace(/^ISSUE-\d+\s+/i, "");
}

function firstGoalLine(goalMarkdown) {
  const lines = String(goalMarkdown).split("\n").map((line) => line.trim()).filter(Boolean);
  const goal = lines.find((line) => !line.startsWith("#") && !line.startsWith("Workspace:") && !line.startsWith("Team Home:") && !line.startsWith("Session:") && !line.startsWith("Provider:"));
  return goal ? `Current goal: ${goal}` : "Current goal: (not set)";
}

async function listMarkdownFiles(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => path.join(dir, entry.name))
    .sort();
}

function uniqueLines(items) {
  const seen = new Set();
  const result = [];
  for (const item of items) {
    const trimmed = String(item).trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

async function hasTmuxSession(sessionName) {
  try {
    await execFileAsync("tmux", ["has-session", "-t", sessionName], {
      maxBuffer: 1024 * 1024,
    });
    return true;
  } catch {
    return false;
  }
}

async function writeHeartbeat(state) {
  await fs.writeFile(
    path.join(args.sessionRoot, "controller", "heartbeat.json"),
    JSON.stringify(
      {
        state,
        updatedAt: new Date().toISOString(),
      },
      null,
      2,
    ),
    "utf8",
  );
}

function parseArgs(argv) {
  const parsed = {
    teamHome: process.cwd(),
    sessionRoot: process.cwd(),
    sessionName: "",
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--team-home") {
      parsed.teamHome = path.resolve(argv[index + 1] ?? process.cwd());
      index += 1;
      continue;
    }
    if (token === "--session-root") {
      parsed.sessionRoot = path.resolve(argv[index + 1] ?? process.cwd());
      index += 1;
      continue;
    }
    if (token === "--session-name") {
      parsed.sessionName = argv[index + 1] ?? "";
      index += 1;
    }
  }

  return parsed;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
