#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";

const args = parseArgs(process.argv.slice(2));
const raw = await readStdin();

if (!raw.trim()) {
  process.exit(0);
}

let payload;
try {
  payload = JSON.parse(raw);
} catch (error) {
  await appendLine(resolveFallbackLog(args.teamHome), JSON.stringify({
    ts: new Date().toISOString(),
    event: "hook_parse_error",
    error: error.message,
    raw: raw.slice(0, 500),
  }));
  process.exit(0);
}

const event = normalizePayload(payload, args);
const monitorDir = path.join(args.teamHome, ".tide", "monitor");
await fs.mkdir(monitorDir, { recursive: true });

const logPath = path.join(monitorDir, `${event.streamId}.jsonl`);
await appendLine(logPath, JSON.stringify(event));
await fs.writeFile(
  path.join(monitorDir, "current-session.json"),
  JSON.stringify(
    {
      streamId: event.streamId,
      sessionId: event.sessionId,
      latestSessionId: event.sessionId,
      logPath,
      targetCwd: event.targetCwd,
      sessionRoot: args.sessionRoot,
      updatedAt: event.ts,
    },
    null,
    2,
  ),
);

process.exit(0);

function normalizePayload(payload, args) {
  const sessionId = payload.session_id ?? payload.sessionId ?? "unknown";
  const toolName = payload.tool_name ?? payload.toolName ?? null;
  const hookEvent = payload.hook_event_name ?? payload.hookEventName ?? "unknown";
  const toolInput = payload.tool_input ?? payload.toolInput ?? {};
  const cwd = payload.cwd ?? payload.workspace ?? args.targetCwd ?? process.cwd();
  const targetAgentName = toolInput.subagent_type ?? payload.subagent_type ?? null;
  const actorName = resolveActorName(hookEvent, toolName, payload, targetAgentName);
  const streamId = args.sessionRoot ? path.basename(args.sessionRoot) : sessionId;

  return {
    ts: new Date().toISOString(),
    streamId,
    sessionId,
    hookEvent,
    toolName,
    targetCwd: cwd,
    sessionRoot: args.sessionRoot,
    summary: summarizeEvent(hookEvent, toolName, toolInput, payload, actorName, targetAgentName),
    actorName,
    targetAgentName,
    toolInput: summarizeInput(toolName, toolInput),
  };
}

function summarizeEvent(hookEvent, toolName, toolInput, payload, actorName, targetAgentName) {
  if (hookEvent === "UserPromptSubmit") {
    return shortText(payload.prompt ?? payload.user_prompt ?? "user prompt submitted");
  }

  if (hookEvent === "SubagentStart") {
    return `subagent start: ${targetAgentName ?? "unknown"}`;
  }

  if (hookEvent === "SubagentStop") {
    return `subagent stop: ${targetAgentName ?? "unknown"}`;
  }

  if (toolName === "Agent") {
    const subagent = targetAgentName ?? "subagent";
    const task = shortText(toolInput.description ?? toolInput.prompt ?? "delegated task");
    return `${hookEvent === "PreToolUse" ? "delegate" : "return"} ${subagent}: ${task}`;
  }

  if (toolName === "Bash") {
    return `${actorName === "boss" ? "boss" : actorName} ${hookEvent === "PreToolUse" ? "bash" : "bash done"}: ${shortText(toolInput.command ?? "")}`;
  }

  if (toolName === "Read" || toolName === "Write" || toolName === "Edit" || toolName === "MultiEdit") {
    return `${actorName === "boss" ? "boss" : actorName} ${toolName.toLowerCase()}: ${toolInput.file_path ?? toolInput.filePath ?? "file"}`;
  }

  if (toolName === "Glob" || toolName === "Grep" || toolName === "LS") {
    return `${actorName === "boss" ? "boss" : actorName} ${toolName.toLowerCase()}: ${shortText(JSON.stringify(toolInput))}`;
  }

  if (hookEvent === "Notification") {
    return shortText(payload.message ?? payload.notification ?? "notification");
  }

  if (hookEvent === "Stop") {
    return "session stop";
  }

  return `${hookEvent}${toolName ? `: ${toolName}` : ""}`;
}

function summarizeInput(toolName, toolInput) {
  if (toolName === "Agent") {
    return {
      subagent: toolInput.subagent_type ?? null,
      task: shortText(toolInput.description ?? toolInput.prompt ?? ""),
    };
  }

  if (toolName === "Bash") {
    return {
      command: shortText(toolInput.command ?? ""),
    };
  }

  if (toolName === "Read" || toolName === "Write" || toolName === "Edit" || toolName === "MultiEdit") {
    return {
      file: toolInput.file_path ?? toolInput.filePath ?? null,
    };
  }

  return {};
}

function resolveActorName(hookEvent, toolName, payload, targetAgentName) {
  if (toolName === "Agent") {
    return "boss";
  }

  if (hookEvent === "SubagentStart" || hookEvent === "SubagentStop") {
    return targetAgentName ?? "boss";
  }

  return payload.subagent_type ?? payload.subagentType ?? "boss";
}

function shortText(value, limit = 140) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length <= limit ? text : `${text.slice(0, limit - 3)}...`;
}

async function appendLine(filePath, line) {
  await fs.appendFile(filePath, `${line}\n`, "utf8");
}

function resolveFallbackLog(teamHome) {
  return path.join(teamHome, ".tide", "monitor", "hook-errors.jsonl");
}

function parseArgs(argv) {
  const parsed = {
    teamHome: process.cwd(),
    sessionRoot: "",
    targetCwd: "",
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
    if (token === "--target-cwd") {
      parsed.targetCwd = path.resolve(argv[index + 1] ?? process.cwd());
      index += 1;
    }
  }

  return parsed;
}

async function readStdin() {
  let result = "";
  for await (const chunk of process.stdin) {
    result += chunk.toString("utf8");
  }
  return result;
}
