#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";

const RESET = "\x1b[0m";

const args = parseArgs(process.argv.slice(2));
const input = await readStdin();

let payload = {};
try {
  payload = input.trim() ? JSON.parse(input) : {};
} catch {
  payload = {};
}

const role = args.role || "agent";
const agentId = args.agentId || role;
const model = payload.model?.display_name ?? payload.model?.id ?? "model";
const currentDir =
  path.basename(payload.workspace?.current_dir ?? payload.cwd ?? process.cwd()) || path.basename(process.cwd());
const branch = await detectGitBranch(payload.workspace?.current_dir ?? payload.cwd ?? process.cwd());
const color = roleColor(agentId);
const label = `${roleIcon(agentId)} ${agentId}`;

const branchPart = branch ? ` | ${branch}` : "";
process.stdout.write(`${color}${label}${RESET} · ${model} · ${currentDir}${branchPart}\n`);

function parseArgs(argv) {
  const parsed = {
    role: "",
    agentId: "",
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--role") {
      parsed.role = argv[index + 1] ?? "";
      index += 1;
      continue;
    }
    if (token === "--agent-id") {
      parsed.agentId = argv[index + 1] ?? "";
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

async function detectGitBranch(cwd) {
  try {
    const head = await fs.readFile(path.join(cwd, ".git", "HEAD"), "utf8");
    const trimmed = head.trim();
    if (trimmed.startsWith("ref: refs/heads/")) {
      return trimmed.replace("ref: refs/heads/", "");
    }
  } catch {
    return "";
  }
  return "";
}

function roleIcon(agentId) {
  if (agentId === "lead") {
    return "L";
  }
  if (agentId === "researcher") {
    return "R";
  }
  if (agentId === "frontend") {
    return "F";
  }
  if (agentId === "backend") {
    return "B";
  }
  if (agentId === "tooling") {
    return "T";
  }
  if (agentId === "reviewer") {
    return "V";
  }
  return "A";
}

function roleColor(agentId) {
  if (agentId === "lead") {
    return "\x1b[38;5;45m";
  }
  if (agentId === "researcher") {
    return "\x1b[38;5;39m";
  }
  if (agentId === "frontend") {
    return "\x1b[38;5;213m";
  }
  if (agentId === "backend") {
    return "\x1b[38;5;220m";
  }
  if (agentId === "tooling") {
    return "\x1b[38;5;50m";
  }
  if (agentId === "reviewer") {
    return "\x1b[38;5;118m";
  }
  return "\x1b[38;5;250m";
}
