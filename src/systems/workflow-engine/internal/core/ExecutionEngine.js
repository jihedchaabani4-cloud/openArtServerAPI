import { randomUUID } from "node:crypto";
import { createLogger, LogEvents, ErrorSystem, sanitizePublicError, getValueByPath } from "#shared";
import { GraphCompiler } from "./GraphCompiler.js";
import { WorkflowExecutor } from "./WorkflowExecutor.js";
import { createJobExecutionContext } from "./JobExecutionContext.js";
import { createDefaultV3NodeRegistry } from "../nodes/index.js";
import { inspectModelMetadata } from "../nodes/base/imageGenerateNode.js";
import { getV3Workflow } from "../workflows/index.js";
import { resolveWorkflowAdapters } from "../adapters.js";
import {
  WorkflowEngineError,
  WorkflowValidationError,
  WorkflowCompilationError,
  WorkflowNotFoundError,
} from "../errors.js";

const engineLogger = createLogger("workflow-engine");
const INACTIVE_MODEL_STATUSES = new Set(["maintenance", "deprecated", "disabled"]);

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeModelIdentifier(modelId) {
  if (typeof modelId !== "string") return "";
  const trimmed = modelId.trim();
  if (!trimmed) return "";
  const meta = inspectModelMetadata(trimmed);
  return meta?.schema?.id || trimmed;
}

function resolveDefaultModelFromWorkflow(workflow) {
  if (!workflow || !Array.isArray(workflow.nodes)) return null;
  for (const node of workflow.nodes) {
    if (node?.type !== "base.image_generate" && node?.type !== "base.video_generate") {
      continue;
    }
    const modelBinding = node.inputs?.model;
    if (typeof modelBinding === "string" && modelBinding.trim()) {
      return modelBinding.trim();
    }
    if (modelBinding && typeof modelBinding === "object" && typeof modelBinding.default === "string" && modelBinding.default.trim()) {
      return modelBinding.default.trim();
    }
  }
  return null;
}

function resolvePlannedBinding(binding, safeInput, plannedOutputs = null) {
  if (isPlainObject(binding)) {
    if (binding.fromNode) {
      const upstream = plannedOutputs?.[binding.fromNode];
      if (upstream && Object.prototype.hasOwnProperty.call(upstream, binding.output)) {
        return upstream[binding.output];
      }
      return undefined;
    }
    if (binding.fromInput) {
      const val = getValueByPath(safeInput, binding.fromInput);
      return val !== undefined ? val : binding.default;
    }
    const resolvedObj = {};
    for (const [k, v] of Object.entries(binding)) {
      const rv = resolvePlannedBinding(v, safeInput, plannedOutputs);
      if (rv !== undefined) {
        resolvedObj[k] = rv;
      }
    }
    return resolvedObj;
  }
  return binding;
}

function resolvePlannedInputs(step, def, safeInput, plannedOutputs = null) {
  const plannedInputs = {};

  for (const [k, spec] of Object.entries(def.INPUT_TYPES?.required || {})) {
    if (spec.default !== undefined) {
      plannedInputs[k] = spec.default;
    }
  }
  for (const [k, spec] of Object.entries(def.INPUT_TYPES?.optional || {})) {
    if (spec.default !== undefined) {
      plannedInputs[k] = spec.default;
    }
  }

  for (const [inputName, binding] of Object.entries(step.inputs || {})) {
    const resolvedVal = resolvePlannedBinding(binding, safeInput, plannedOutputs);
    if (resolvedVal !== undefined) {
      plannedInputs[inputName] = resolvedVal;
    }
  }

  return plannedInputs;
}

/**
 * ExecutionEngine (Queue-Free Single-Execution Workflow Engine Core)
 *
 * Exposes 3 pure single-execution operations (zero Redis, BullMQ, queues, or domain DB imports):
 * - `verifyInput(workflowOrId, input)`: read-only dry-run contract & DAG validator (never throws).
 * - `calculateCost(workflowOrId, input)`: read-only dry-run cost estimator (fail-closed).
 * - `runWorkflow(workflowOrId, input, opts)`: immediate in-process DAG execution inside an isolated
 *   `JobExecutionContext` with pre-Wave-1 adapter validation and instance/per-run lifecycle hooks.
 */
export class ExecutionEngine {
  constructor({
    registry = null,
    compiler = null,
    executor = null,
    adapters = null,
    onSuccess = null,
    onFailure = null,
  } = {}) {
    this.registry = registry || createDefaultV3NodeRegistry();
    this.compiler = compiler || new GraphCompiler(this.registry);
    this.executor = executor || new WorkflowExecutor(this.registry, this.compiler);
    this.adapters = adapters && typeof adapters === "object" ? { ...adapters } : {};

    this._successHooks = [];
    this._failureHooks = [];
    if (typeof onSuccess === "function") this._successHooks.push(onSuccess);
    if (typeof onFailure === "function") this._failureHooks.push(onFailure);
  }

  onSuccess(handler) {
    if (typeof handler !== "function") return () => {};
    this._successHooks.push(handler);
    return () => {
      const idx = this._successHooks.indexOf(handler);
      if (idx !== -1) this._successHooks.splice(idx, 1);
    };
  }

  onFailure(handler) {
    if (typeof handler !== "function") return () => {};
    this._failureHooks.push(handler);
    return () => {
      const idx = this._failureHooks.indexOf(handler);
      if (idx !== -1) this._failureHooks.splice(idx, 1);
    };
  }

  async #notifySuccess(payload, perRunHook = null) {
    const hooks = typeof perRunHook === "function"
      ? [...this._successHooks, perRunHook]
      : this._successHooks;
    for (const hook of hooks) {
      await Promise.resolve(hook(payload)).catch((hookErr) => {
        engineLogger.warn(
          { runId: payload?.runId, workflowId: payload?.workflowId, err: hookErr?.message },
          "[ExecutionEngine] onSuccess hook encountered an error"
        );
      });
    }
  }

  async #notifyFailure(payload, perRunHook = null) {
    const hooks = typeof perRunHook === "function"
      ? [...this._failureHooks, perRunHook]
      : this._failureHooks;
    for (const hook of hooks) {
      await Promise.resolve(hook(payload)).catch((hookErr) => {
        engineLogger.warn(
          { runId: payload?.runId, workflowId: payload?.workflowId, err: hookErr?.message },
          "[ExecutionEngine] onFailure hook encountered an error"
        );
      });
    }
  }

  resolveWorkflow(workflowOrId) {
    if (workflowOrId && typeof workflowOrId === "object" && workflowOrId.id) {
      return workflowOrId;
    }
    if (typeof workflowOrId === "string" && workflowOrId.trim()) {
      const resolved = getV3Workflow(workflowOrId.trim());
      if (resolved) return resolved;
      throw new WorkflowNotFoundError(`Workflow "${workflowOrId}" not found`, {
        resourceId: workflowOrId,
        code: "USE_CASE_NOT_FOUND",
      });
    }
    throw new WorkflowValidationError("A valid workflow blueprint or workflowId is required");
  }

  verifyInput(workflowOrId, input = {}) {
    let workflow;
    try {
      workflow = this.resolveWorkflow(workflowOrId);
    } catch (err) {
      return {
        valid: false,
        workflowId: typeof workflowOrId === "string" ? workflowOrId : null,
        missing: [],
        errors: [
          {
            code: "USE_CASE_NOT_FOUND",
            message: err?.message || `Workflow "${String(workflowOrId)}" not found`,
          },
        ],
      };
    }

    const safeInput = input && typeof input === "object" ? input : {};
    const missing = [];
    const errors = [];
    const rules = workflow.rules && typeof workflow.rules === "object" ? workflow.rules : null;

    const rawInputModel = typeof safeInput.model === "string" ? safeInput.model.trim() : "";
    const defaultWorkflowModel =
      (typeof rules?.lockedModel === "string" && rules.lockedModel.trim()) ||
      resolveDefaultModelFromWorkflow(workflow) ||
      "";
    const effectiveModel = rawInputModel || defaultWorkflowModel;
    const modelMeta = effectiveModel ? inspectModelMetadata(effectiveModel) : null;
    const modelSchema = modelMeta?.schema || null;

    const requiredInputs = Array.isArray(workflow.requiredInputs) ? workflow.requiredInputs : [];
    const promptPolicy = typeof rules?.promptPolicy === "string" ? rules.promptPolicy : null;

    const isPromptRequired = () => {
      if (promptPolicy === "required") return true;
      if (promptPolicy === "optional" || promptPolicy === "none") return false;
      if (promptPolicy === "schema") {
        // Default to required when schema is unavailable (preserves unit tests with mock models)
        return !modelSchema ? true : modelSchema.parameters?.prompt?.required === true;
      }
      return requiredInputs.includes("prompt");
    };

    for (const reqField of requiredInputs) {
      if (reqField === "prompt" && promptPolicy !== null && !isPromptRequired()) {
        continue;
      }
      const val = safeInput[reqField];
      if (val === undefined || val === null || (typeof val === "string" && !val.trim())) {
        missing.push(reqField);
        errors.push({
          code: "MISSING_REQUIRED_INPUT",
          field: reqField,
          message: `Workflow "${workflow.id}" requires input "${reqField}"`,
        });
      }
    }

    if (promptPolicy !== null && !requiredInputs.includes("prompt") && isPromptRequired()) {
      const promptVal = safeInput.prompt;
      if (promptVal === undefined || promptVal === null || (typeof promptVal === "string" && !promptVal.trim())) {
        missing.push("prompt");
        errors.push({
          code: "MISSING_REQUIRED_INPUT",
          field: "prompt",
          message: `Workflow "${workflow.id}" requires input "prompt"`,
        });
      }
    }

    if (rules) {
      if (rules.allowClientModelSelection === false && rawInputModel) {
        const lockedModel =
          (typeof rules.lockedModel === "string" && rules.lockedModel.trim()) || defaultWorkflowModel;
        const lockedCanonical = normalizeModelIdentifier(lockedModel);
        const inputCanonical = normalizeModelIdentifier(rawInputModel);
        if (!lockedCanonical || inputCanonical !== lockedCanonical) {
          errors.push({
            code: "MODEL_LOCKED",
            field: "model",
            message: `Workflow "${workflow.id}" locks model to "${lockedModel || lockedCanonical}"; client model "${rawInputModel}" is not allowed`,
          });
        }
      }

      if (rules.maxOutputs !== undefined && rules.maxOutputs !== null) {
        const maxOutputs = Number(rules.maxOutputs);
        const params =
          safeInput.parameters && typeof safeInput.parameters === "object" && !Array.isArray(safeInput.parameters)
            ? safeInput.parameters
            : {};
        for (const countKey of ["batch_size", "output_count"]) {
          const rawCount = params[countKey];
          if (rawCount !== undefined && rawCount !== null && rawCount !== "") {
            const numericCount = Number(rawCount);
            if (!Number.isFinite(numericCount) || numericCount > maxOutputs) {
              errors.push({
                code: "MAX_OUTPUTS_EXCEEDED",
                field: `parameters.${countKey}`,
                message: `Workflow "${workflow.id}" allows at most ${maxOutputs} output(s); received ${countKey}=${rawCount}`,
              });
            }
          }
        }
      }

      if (modelSchema) {
        if (rules.allowSystemOnlyModels === false && modelMeta?.isSystemOnly) {
          errors.push({
            code: "MODEL_NOT_ALLOWED",
            field: "model",
            message: `Model "${modelSchema.id}" is system-only and not allowed for workflow "${workflow.id}"`,
          });
        }

        const modelStatus = typeof modelSchema.status === "string" ? modelSchema.status.trim().toLowerCase() : "active";
        if (INACTIVE_MODEL_STATUSES.has(modelStatus)) {
          errors.push({
            code: "MODEL_INACTIVE",
            field: "model",
            message: `Model "${modelSchema.id}" is currently "${modelStatus}" and cannot be used in workflow "${workflow.id}"`,
          });
        }

        if (Array.isArray(rules.allowedTasks) && rules.allowedTasks.length > 0) {
          const modelTasks = Array.isArray(modelSchema.tasks) ? modelSchema.tasks : [];
          const hasAllowedTask = modelTasks.some((t) => rules.allowedTasks.includes(t));
          if (!hasAllowedTask) {
            errors.push({
              code: "MODEL_TASK_MISMATCH",
              field: "model",
              message: `Model "${modelSchema.id}" (tasks: ${modelTasks.join(", ") || "none"}) is not allowed for workflow "${workflow.id}" (allowedTasks: ${rules.allowedTasks.join(", ")})`,
            });
          }
        }
      }
    }

    try {
      this.compiler.compile(workflow);
    } catch (compileErr) {
      errors.push({
        code: "COMPILATION_ERROR",
        message: compileErr?.message || String(compileErr),
      });
    }

    return {
      valid: errors.length === 0,
      workflowId: workflow.id,
      missing,
      errors,
    };
  }

  calculateCost(workflowOrId, input = {}) {
    const workflow = this.resolveWorkflow(workflowOrId);
    const plan = this.compiler.compile(workflow);
    const safeInput = input && typeof input === "object" ? input : {};

    let totalCredits = 0;
    const breakdown = [];
    const plannedOutputs = {};

    for (const step of plan.activeNodes) {
      const def = this.registry.get(step.type);
      const plannedInputs = resolvePlannedInputs(step, def, safeInput, plannedOutputs);

      if (typeof def.planOutputs === "function") {
        const nodePlanOut = def.planOutputs(plannedInputs);
        if (nodePlanOut && typeof nodePlanOut === "object") {
          plannedOutputs[step.id] = nodePlanOut;
        }
      }

      let credits = 0;
      if (typeof def.estimateCost === "function") {
        const rawCredits = def.estimateCost(plannedInputs);
        if (typeof rawCredits !== "number" || !Number.isFinite(rawCredits) || rawCredits < 0) {
          const err = new WorkflowCompilationError(
            `Invalid cost estimate (${String(rawCredits)}) returned by node "${step.id}" (${step.type})`
          );
          err.code = "PRICING_CONFIG_ERROR";
          err.category = "SERVER_FAULT";
          err.statusCode = 500;
          err.retryable = false;
          throw err;
        }
        credits = rawCredits;
      }

      totalCredits += credits;
      breakdown.push({
        nodeId: step.id,
        nodeType: step.type,
        credits,
      });
    }

    return {
      totalCredits,
      breakdown,
    };
  }

  #assertRequiredAdaptersBeforeWave1(plan, safeInput, effectiveContext) {
    for (const step of plan.activeNodes) {
      // If caller overrode execution for this step/type (e.g. unit tests), skip adapter check for it.
      if (
        typeof effectiveContext?.nodeExecutors?.[step.type] === "function" ||
        typeof effectiveContext?.nodeExecutors?.[step.id] === "function"
      ) {
        continue;
      }

      const def = this.registry.get(step.type);
      let required = [];

      if (typeof def.getRequiredAdapters === "function") {
        const plannedInputs = resolvePlannedInputs(step, def, safeInput);
        const dynamicReqs = def.getRequiredAdapters(plannedInputs, effectiveContext, step);
        if (Array.isArray(dynamicReqs)) {
          required = dynamicReqs;
        }
      } else if (Array.isArray(def.REQUIRED_ADAPTERS)) {
        required = def.REQUIRED_ADAPTERS;
      }

      for (const adapterName of required) {
        if (typeof effectiveContext?.[adapterName] !== "function") {
          throw new WorkflowEngineError(
            "WORKFLOW_ADAPTER_NOT_CONFIGURED",
            `Workflow adapter "${adapterName}" required by node "${step.id}" (${step.type}) is not configured`,
            {
              statusCode: 500,
              category: "SERVER_FAULT",
              isInternal: true,
              context: { adapter: adapterName, nodeId: step.id, nodeType: step.type },
            }
          );
        }
      }
    }
  }

  async runWorkflow(
    workflowOrId,
    input = {},
    {
      userId = null,
      executionId = null,
      runId = null,
      jobId = null,
      serverContext = null,
      jobContext = null,
      nodeContext = {},
      adapters = null,
      onSuccess = null,
      onFailure = null,
    } = {}
  ) {
    const workflow = this.resolveWorkflow(workflowOrId);
    const effectiveRunId = runId || executionId || randomUUID();
    const safeInput = input && typeof input === "object" ? input : {};

    const resolvedAssetId =
      serverContext?.assetId ??
      serverContext?.workflowId ??
      nodeContext?.assetId ??
      nodeContext?.workflowId ??
      null;

    const jobCtx =
      jobContext && jobContext.cache instanceof Map
        ? jobContext
        : createJobExecutionContext({
            executionId: effectiveRunId,
            runId: effectiveRunId,
            jobId,
            userId,
            blueprintId: workflow.id,
            assetId: resolvedAssetId,
            workflowId: resolvedAssetId,
          });

    const effectiveAssetId = jobCtx.identity.assetId ?? jobCtx.identity.workflowId ?? resolvedAssetId;
    const effectiveAdaptersAndContext = {
      ...resolveWorkflowAdapters(this.adapters, adapters, nodeContext),
      runId: jobCtx.identity.runId,
      executionId: jobCtx.identity.executionId,
      jobId: jobCtx.identity.jobId,
      userId,
      assetId: effectiveAssetId,
      workflowId: effectiveAssetId,
    };

    try {
      jobCtx.markRunning();

      const plan = this.compiler.compile(workflow);
      if (this.executor instanceof WorkflowExecutor) {
        const validation = this.verifyInput(workflow, safeInput);
        if (!validation.valid) {
          const firstErr =
            validation.errors.find((e) => e.code !== "COMPILATION_ERROR") || validation.errors[0];
          throw new WorkflowValidationError(
            firstErr?.message || `Workflow "${workflow.id}" input validation failed`,
            {
              field: firstErr?.field || null,
              code: firstErr?.code || "WORKFLOW_VALIDATION_ERROR",
              context: {
                workflowId: workflow.id,
                errors: validation.errors,
              },
            }
          );
        }
      }
      this.#assertRequiredAdaptersBeforeWave1(plan, safeInput, effectiveAdaptersAndContext);

      const execResult = await this.executor.execute({
        workflow,
        input: safeInput,
        jobContext: jobCtx,
        context: effectiveAdaptersAndContext,
      });

      if (!execResult || execResult.status !== "completed") {
        throw new WorkflowEngineError({
          code: "WORKFLOW_INCOMPLETE",
          message: `Workflow did not complete successfully (status: ${execResult?.status || "unknown"})`,
          statusCode: 500,
          isInternal: true,
        });
      }

      jobCtx.markCompleted();

      const result = {
        ...execResult,
        status: "completed",
        workflowId: workflow.id,
        runId: jobCtx.identity.runId,
        executionId: jobCtx.identity.executionId,
        jobId: jobCtx.identity.jobId,
        terminalOutputs: execResult.terminalOutputs,
        nodeOutputs: execResult.nodeOutputs,
        cacheHits: execResult.cacheHits,
        wavesExecuted: execResult.wavesExecuted,
        state: { ...jobCtx.state },
      };

      await this.#notifySuccess(
        {
          stage: "execute",
          runId: jobCtx.identity.runId,
          workflowId: workflow.id,
          userId,
          input: safeInput,
          serverContext,
          result,
        },
        onSuccess
      );

      return result;
    } catch (err) {
      const report = ErrorSystem.process(err, {
        runId: jobCtx.identity.runId,
        executionId: jobCtx.identity.executionId,
        userId,
        nodeId: err?.nodeId,
      });
      const sanitized = sanitizePublicError(err);
      err.errorReport = {
        ...report,
        sanitized,
      };

      engineLogger.error(
        {
          event: LogEvents.USECASE_FAILED,
          workflowId: workflow?.id,
          runId: jobCtx.identity.runId,
          nodeId: err?.nodeId || null,
          errorCode: sanitized.code,
          errorCategory: sanitized.category,
          err: err.message,
        },
        `[ExecutionEngine] Execution failed for "${workflow?.id}": ${err.message}`
      );

      const failMsg = sanitized.userMessage || report.user?.message || "Workflow execution failed";
      const failCode = sanitized.code || err.code || report.user?.code || "WORKFLOW_EXECUTION_FAILED";

      await this.#notifyFailure(
        {
          stage: "execute",
          runId: jobCtx.identity.runId,
          workflowId: workflow?.id,
          userId,
          input: safeInput,
          serverContext,
          nodeId: err?.nodeId || null,
          errorCode: failCode,
          errorMessage: failMsg,
          error: err,
          errorReport: err.errorReport,
        },
        onFailure
      );

      jobCtx.markFailed(err);
      throw err;
    } finally {
      jobCtx.dispose();
    }
  }
}

export default ExecutionEngine;
