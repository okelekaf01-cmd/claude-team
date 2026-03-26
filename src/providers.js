import { spawn } from "node:child_process";

export function createProviderRegistry(config) {
  const providers = config.providers ?? {};

  return {
    async run(agent, prompt, options = {}) {
      const providerName = options.providerName ?? agent.provider ?? config.orchestration.defaultProvider ?? "mock";
      const provider = providers[providerName];
      if (!provider) {
        throw new Error(`Unknown provider "${providerName}"`);
      }

      if (provider.type === "mock") {
        return runMockProvider(agent, prompt, provider, options);
      }

      if (provider.type === "claude") {
        return runClaudeProvider(agent, prompt, provider, options);
      }

      throw new Error(`Unsupported provider type "${provider.type}"`);
    },
  };
}

async function runMockProvider(agent, prompt, provider, options) {
  const waitMs = randomInt(provider.minDelayMs ?? 700, provider.maxDelayMs ?? 1600);
  await sleep(waitMs, options.signal);

  if (options.mode === "plan") {
    const tasks = options.availableAgents.map((worker, index) => ({
      id: `task-${worker.id}`,
      agentId: worker.id,
      title: defaultTaskTitle(worker, options.goal, index),
      prompt: [
        `Goal: ${options.goal}`,
        `Agent focus: ${worker.brief ?? worker.role}`,
        "Work in read-only analysis mode unless the operator explicitly asks for edits.",
        "Return: summary, key files, risks, and next moves.",
      ].join("\n"),
      deliverable: `A concise ${worker.role} summary with concrete file references and next steps.`,
      priority: index === 0 ? "high" : "medium",
    }));

    return {
      text: JSON.stringify({ tasks }, null, 2),
      durationMs: waitMs,
      parsed: { tasks },
    };
  }

  if (options.mode === "review") {
    const summary = [
      `Final recommendation for: ${options.goal}`,
      "",
      ...options.workerResults.map((result) => `- ${result.agent.name}: ${firstLine(result.output)}`),
      "",
      "Suggested next move: turn the strongest recommendation into an implementation slice.",
    ].join("\n");

    return {
      text: summary,
      durationMs: waitMs,
    };
  }

  return {
    text: [
      `Summary for ${agent.name}`,
      "",
      `I focused on: ${agent.brief ?? agent.role}.`,
      `Operator goal: ${options.goal}`,
      "",
      "Key files to inspect next:",
      "- package.json",
      "- tide.config.json",
      "- src/index.js",
      "",
      `Recommended next step: ${defaultRecommendation(agent)}`,
      "",
      `Prompt digest: ${compactPrompt(prompt)}`,
    ].join("\n"),
    durationMs: waitMs,
  };
}

async function runClaudeProvider(agent, prompt, provider, options) {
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
  if (provider.noSessionPersistence) {
    args.push("--no-session-persistence");
  }
  if (options.cwd) {
    args.push("--add-dir", options.cwd);
  }

  args.push("-p", prompt);

  const result = await collectCommand(provider.command ?? "claude", args, {
    cwd: options.cwd,
    signal: options.signal,
  });

  return {
    text: result.stdout.trim(),
    stderr: result.stderr.trim(),
    durationMs: result.durationMs,
  };
}

async function collectCommand(command, args, options) {
  const startedAt = Date.now();

  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let finished = false;

    const abortHandler = () => {
      child.kill("SIGTERM");
      reject(new Error(`Command aborted: ${command}`));
    };

    if (options.signal) {
      if (options.signal.aborted) {
        abortHandler();
        return;
      }
      options.signal.addEventListener("abort", abortHandler, { once: true });
    }

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (error) => {
      if (finished) {
        return;
      }
      finished = true;
      reject(error);
    });

    child.on("close", (code) => {
      if (finished) {
        return;
      }
      finished = true;

      if (options.signal) {
        options.signal.removeEventListener("abort", abortHandler);
      }

      const result = {
        code,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
      };

      if (code !== 0) {
        reject(new Error(stderr.trim() || `Command failed with exit code ${code}`));
        return;
      }

      resolve(result);
    });
  });
}

function compactPrompt(prompt) {
  return prompt.replace(/\s+/g, " ").trim().slice(0, 120);
}

function defaultTaskTitle(agent, goal, index) {
  if (agent.id === "researcher") {
    return `Map the repo for "${goal}"`;
  }
  if (agent.id === "frontend") {
    return `Assess operator-facing flow for "${goal}"`;
  }
  if (agent.id === "backend") {
    return `Assess orchestration runtime for "${goal}"`;
  }
  if (agent.id === "tooling") {
    return `Assess tooling and safety rails for "${goal}"`;
  }
  return `Specialist pass ${index + 1} for "${goal}"`;
}

function defaultRecommendation(agent) {
  if (agent.id === "researcher") {
    return "turn the repo map into explicit ownership boundaries";
  }
  if (agent.id === "frontend") {
    return "tighten the operator journey and pane layout";
  }
  if (agent.id === "backend") {
    return "introduce a runner that can supervise real child agent processes";
  }
  if (agent.id === "tooling") {
    return "add process guards, artifacts, and safe command defaults";
  }
  return "distill the findings into a concrete next slice";
}

function firstLine(value) {
  return value.split("\n").find((line) => line.trim()) ?? "";
}

function randomInt(min, max) {
  return Math.floor(min + Math.random() * (max - min + 1));
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(resolve, ms);

    const abort = () => {
      clearTimeout(timeout);
      reject(new Error("Operation aborted"));
    };

    if (!signal) {
      return;
    }

    if (signal.aborted) {
      abort();
      return;
    }

    signal.addEventListener("abort", abort, { once: true });
  });
}
