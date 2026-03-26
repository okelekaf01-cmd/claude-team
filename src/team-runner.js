import fs from "node:fs/promises";
import path from "node:path";

import { createProviderRegistry } from "./providers.js";
import { buildReviewPrompt, createTeamPlan, laneStatus } from "./team-plan.js";
import {
  bumpTick,
  createTeamState,
  pushEvent,
  recalculate,
  setAgentState,
  setArtifactsDir,
  updateTask,
  upsertTask,
} from "./team-state.js";

export async function runTeam(options) {
  const providerRegistry = createProviderRegistry(options.config);
  const providerName = options.providerName ?? options.config.orchestration.defaultProvider ?? "mock";
  const state = createTeamState(options.config, options.goal, providerName);

  emit(options, state);

  const artifactsDir = await createArtifactsDirectory(
    options.cwd,
    options.config.orchestration.artifactDir ?? ".tide/runs",
  );
  setArtifactsDir(state, artifactsDir);
  bumpTick(state);
  pushEvent(state, `Artifacts will be stored in ${path.relative(options.cwd, artifactsDir)}`);
  emit(options, state);

  let plan;

  try {
    const previewPlan = await createTeamPlan({
      config: options.config,
      cwd: options.cwd,
      goal: options.goal,
      providerName,
      providerRegistry,
      signal: options.signal,
      onPlannerError(error) {
        pushEvent(state, `Planner fallback activated: ${error.message}`);
      },
    });
    plan = previewPlan;
  } catch (error) {
    pushEvent(state, `Planner step failed unexpectedly: ${error.message}`);
    throw error;
  }

  const { planner, reviewer, workers, assignments } = plan;

  upsertTask(state, {
    id: "plan-objective",
    title: `Plan the operator goal: ${options.goal}`,
    lane: planner?.lane ?? "command",
    owner: planner?.id ?? "planner",
    status: "done",
    progress: 1,
    branch: "team/plan",
    priority: "high",
  });
  setAgentState(state, planner?.id, {
    task: `assigned ${assignments.length} tasks`,
    status: "ready",
    load: 0.16,
  });
  pushEvent(state, `${planner?.name ?? "planner"} assigned ${assignments.length} specialist tasks`);

  state.totals.handoffs += assignments.length;
  bumpTick(state);

  await fs.writeFile(path.join(artifactsDir, "plan.json"), JSON.stringify({ goal: options.goal, tasks: assignments }, null, 2));
  emit(options, state);

  const workerResults = [];
  const maxParallel = Math.max(1, Math.min(options.config.orchestration.maxParallel ?? 3, assignments.length));
  let assignmentIndex = 0;

  await Promise.all(
    Array.from({ length: maxParallel }, async () => {
      while (assignmentIndex < assignments.length) {
        const currentIndex = assignmentIndex;
        assignmentIndex += 1;
        const assignment = assignments[currentIndex];
        const agent = workers.find((item) => item.id === assignment.agentId);
        if (!agent) {
          continue;
        }

        upsertTask(state, {
          id: assignment.id,
          title: assignment.title,
          lane: agent.lane,
          owner: agent.id,
          status: "running",
          progress: 0.25,
          branch: `team/${agent.id}`,
          priority: assignment.priority,
        });
        setAgentState(state, agent.id, {
          task: assignment.title,
          status: laneStatus(agent.lane),
          load: 0.68,
        });
        pushEvent(state, `${agent.name} started: ${assignment.title}`);
        bumpTick(state);
        emit(options, state);

        try {
          const result = await providerRegistry.run(agent, assignment.prompt, {
            mode: "work",
            cwd: options.cwd,
            goal: options.goal,
            providerName,
            signal: options.signal,
          });

          const outputPath = path.join(artifactsDir, `${agent.id}.md`);
          await fs.writeFile(outputPath, result.text.trim() + "\n");

          workerResults.push({
            agent,
            assignment,
            output: result.text.trim(),
            durationMs: result.durationMs,
            outputPath,
          });

          updateTask(state, assignment.id, {
            status: "done",
            progress: 1,
          });
          setAgentState(state, agent.id, {
            task: "summary delivered",
            status: "ready",
            load: 0.18,
          });
          state.totals.handoffs += 1;
          pushEvent(state, `${agent.name} delivered a specialist summary`);
        } catch (error) {
          workerResults.push({
            agent,
            assignment,
            output: `FAILED: ${error.message}`,
            durationMs: 0,
          });

          updateTask(state, assignment.id, {
            status: "failed",
            progress: 1,
          });
          setAgentState(state, agent.id, {
            task: "failed to complete assignment",
            status: "error",
            load: 0.2,
            confidence: Math.max(0.35, (agent.confidence ?? 0.8) - 0.18),
          });
          pushEvent(state, `${agent.name} failed: ${error.message}`);
        }

        bumpTick(state);
        emit(options, state);
      }
    }),
  );

  upsertTask(state, {
    id: "review-findings",
    title: "Merge specialist findings into one operator-facing result",
    lane: reviewer?.lane ?? "review",
    owner: reviewer?.id ?? "reviewer",
    status: "running",
    progress: 0.2,
    branch: "team/review",
    priority: "high",
  });
  setAgentState(state, reviewer?.id, {
    task: "reviewing specialist outputs",
    status: "reviewing",
    load: 0.62,
  });
  pushEvent(state, `${reviewer?.name ?? "reviewer"} is merging the specialist outputs`);
  bumpTick(state);
  emit(options, state);

  const reviewResult = await providerRegistry.run(
    reviewer,
    buildReviewPrompt(options.goal, workerResults),
    {
      mode: "review",
      cwd: options.cwd,
      goal: options.goal,
      workerResults,
      providerName,
      signal: options.signal,
    },
  );

  const reviewPath = path.join(artifactsDir, "review.md");
  await fs.writeFile(reviewPath, reviewResult.text.trim() + "\n");
  await fs.writeFile(
    path.join(artifactsDir, "run.json"),
    JSON.stringify(
      {
        goal: options.goal,
        provider: providerName,
        workers: workerResults.map((result) => ({
          agentId: result.agent.id,
          title: result.assignment.title,
          durationMs: result.durationMs,
          outputPath: result.outputPath ? path.relative(options.cwd, result.outputPath) : null,
        })),
        reviewPath: path.relative(options.cwd, reviewPath),
      },
      null,
      2,
    ),
  );

  updateTask(state, "review-findings", {
    status: "done",
    progress: 1,
  });
  setAgentState(state, reviewer?.id, {
    task: "final summary ready",
    status: "ready",
    load: 0.16,
  });
  state.totals.releases += 1;
  pushEvent(state, `${reviewer?.name ?? "reviewer"} published the final team summary`);
  bumpTick(state);
  emit(options, state);

  return {
    state: recalculate(state),
    artifactsDir,
    assignments,
    workerResults,
    review: reviewResult.text.trim(),
    reviewPath,
  };
}

function emit(options, state) {
  options.onUpdate?.(state);
}

function createArtifactsDirectory(cwd, relativeRoot) {
  const runId = new Date().toISOString().replaceAll(":", "-");
  const dir = path.join(cwd, relativeRoot, runId);
  return fs.mkdir(dir, { recursive: true }).then(() => dir);
}
