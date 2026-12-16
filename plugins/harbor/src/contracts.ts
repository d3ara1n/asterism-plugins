import { z } from "zod";
import { defineCall, defineHeadlessCommand, pluginNamespace, thinkingSchema } from "@asterism-app/sdk/contracts";

export const ns = pluginNamespace("asterism.harbor");

export const harborSettingsSchema = z.strictObject({
  /** Harbor CLI executable (for example "harbor" or "/path/to/.venv/bin/harbor"). */
  harborCommand: z.string().trim().min(1).default("harbor"),
  /** Directory where Harbor stores job folders. Empty resolves to ~/.harbor/jobs. */
  jobsDir: z.string().trim().default(""),
  /** Path to the prepared Harbor evaluation archive used by BaseInstalledAgent. */
  headlessBundlePath: z.string().trim().default(""),
  /** Explicit evaluation files, required when starting a job. */
  configPath: z.string().trim().default(""),
  builtinConfigPath: z.string().trim().default(""),
  /** Optional extra plugin directories loaded into task containers (for example apply-patch). */
  extraPlugins: z.array(z.string().trim().min(1)).default([]),
});
export type HarborSettingsData = z.infer<typeof harborSettingsSchema>;

export const HarborSettings = ns.config(harborSettingsSchema, {
  harborCommand: "harbor",
  jobsDir: "",
  headlessBundlePath: "",
  configPath: "",
  builtinConfigPath: "",
  extraPlugins: [],
});

export const trialUsageSchema = z.strictObject({
  requests: z.number().int().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  totalTokens: z.number().int().nonnegative().nullable(),
  reasoningTokens: z.number().int().nonnegative().nullable(),
  cacheReadTokens: z.number().int().nonnegative().nullable(),
  cacheWriteTokens: z.number().int().nonnegative().nullable(),
  durationMs: z.number().nonnegative(),
  models: z.array(z.string()),
});

export const HarborTrialInput = z.strictObject({
  instruction: z.string().min(1).describe("Harbor task instruction."),
  cwd: z.string().min(1).describe("Task working directory linked as a native Directory resource."),
  agent: z.string().trim().min(1).default("general").describe("Built-in or configured Agent role ID."),
  model: z.string().trim().min(1).nullable().default(null).describe("Asterism model expression (provider/model), or null to use the role default."),
  thinking: thinkingSchema.nullable().default(null).describe("Thinking level override, or null to inherit."),
  creations: z.array(z.string().trim().min(1)).default([]).describe("Optional additional creation entry IDs assembled into the initial session."),
  agentName: z.string().trim().min(1).default("asterism").describe("Agent name stamped into ATIF trajectory."),
  agentVersion: z.string().trim().min(1).default("0.1.0").describe("Agent version stamped into ATIF trajectory."),
  modelLabel: z.string().trim().min(1).nullable().default(null).describe("Canonical model name stamped into ATIF trajectory."),
  trajectoryPath: z.string().trim().min(1).optional().describe("File path where ATIF-v1.8 trajectory.json is written."),
  metadataPath: z.string().trim().min(1).optional().describe("Optional file path where trial summary metadata JSON is written."),
});
export type HarborTrialInputData = z.infer<typeof HarborTrialInput>;

export const HarborTrialOutput = z.strictObject({
  sessionId: z.string().min(1),
  agentId: z.string().min(1),
  reason: z.enum(["completed", "failed", "cancelled", "limited"]),
  text: z.string().nullable(),
  trajectoryPath: z.string().nullable(),
  steps: z.number().int().nonnegative(),
  resourcesCreated: z.array(z.string()),
  usage: trialUsageSchema,
});
export type HarborTrialOutputData = z.infer<typeof HarborTrialOutput>;

export const messages = ns.messages("en", {
  trialTitle: { id: "entry.trial.title", defaultMessage: "Harbor trial" },
  viewTitle: { id: "view.title", defaultMessage: "Harbor" },
  settingsTitle: { id: "settings.title", defaultMessage: "Harbor" },
  settingsSummary: { id: "settings.summary", defaultMessage: "Configure Harbor CLI, job storage, runtime archive, and evaluation settings." },
  tabJobs: { id: "tab.jobs", defaultMessage: "Jobs" },
  tabLaunch: { id: "tab.launch", defaultMessage: "New Job" },
  tabCompare: { id: "tab.compare", defaultMessage: "Compare" },
  refresh: { id: "action.refresh", defaultMessage: "Refresh" },
  startJob: { id: "action.startJob", defaultMessage: "Start Harbor Job" },
  stopJob: { id: "action.stopJob", defaultMessage: "Stop Job" },
  uploadPublic: { id: "action.uploadPublic", defaultMessage: "Upload Public (Leaderboard)" },
  uploadPrivate: { id: "action.uploadPrivate", defaultMessage: "Upload Private" },
  save: { id: "action.save", defaultMessage: "Save" },
  saved: { id: "status.saved", defaultMessage: "Saved" },
  harborCli: { id: "field.harborCli", defaultMessage: "Harbor CLI" },
  jobsDir: { id: "field.jobsDir", defaultMessage: "Jobs directory" },
  headlessBundle: { id: "field.headlessBundle", defaultMessage: "Headless runtime archive (.tgz)" },
  configPath: { id: "field.configPath", defaultMessage: "Host configuration.json path (required)" },
  builtinConfigPath: { id: "field.builtinConfigPath", defaultMessage: "Builtin config.json path (required)" },
  extraPlugins: { id: "field.extraPlugins", defaultMessage: "Extra container plugins (one path per line)" },
  dataset: { id: "field.dataset", defaultMessage: "Dataset or task" },
  environment: { id: "field.environment", defaultMessage: "Sandbox environment" },
  model: { id: "field.model", defaultMessage: "Model (provider/model)" },
  thinking: { id: "field.thinking", defaultMessage: "Reasoning effort" },
  role: { id: "field.role", defaultMessage: "Agent role" },
  attempts: { id: "field.attempts", defaultMessage: "Attempts per task (-k)" },
  concurrency: { id: "field.concurrency", defaultMessage: "Concurrent trials (-n)" },
  jobName: { id: "field.jobName", defaultMessage: "Job name (optional)" },
  baselineJob: { id: "compare.baseline", defaultMessage: "Baseline job" },
  candidateJob: { id: "compare.candidate", defaultMessage: "Candidate job" },
  auditReady: { id: "audit.ready", defaultMessage: "Ready for leaderboard submission" },
  auditBlocked: { id: "audit.blocked", defaultMessage: "Not ready for submission" },
  noJobs: { id: "empty.jobs", defaultMessage: "No Harbor jobs found in the configured jobs directory." },
  cliMissing: { id: "status.cliMissing", defaultMessage: "Harbor CLI not found. Install harbor (uv tool install harbor) or set its path in Settings." },
  runningBanner: { id: "status.running", defaultMessage: "Harbor job running" },
});

export const HarborTrialCommand = defineHeadlessCommand(ns.name("trial"), {
  kind: "task",
  title: messages.trialTitle,
  description: "Run one native Harbor evaluation trial in the task working directory and export an ATIF-v1.8 trajectory.",
  input: HarborTrialInput,
  output: HarborTrialOutput,
});

export const trialSummarySchema = z.strictObject({
  trialName: z.string(),
  taskName: z.string(),
  path: z.string(),
  reward: z.number().nullable(),
  passed: z.boolean().nullable(),
  error: z.string().nullable(),
  hasTrajectory: z.boolean(),
  trajectoryPath: z.string().nullable(),
  steps: z.number().int().nonnegative().nullable(),
  promptTokens: z.number().int().nonnegative().nullable(),
  completionTokens: z.number().int().nonnegative().nullable(),
  cachedTokens: z.number().int().nonnegative().nullable(),
  costUsd: z.number().nonnegative().nullable(),
  durationSec: z.number().nonnegative().nullable(),
});
export type TrialSummary = z.infer<typeof trialSummarySchema>;

export const submissionAuditSchema = z.strictObject({
  ready: z.boolean(),
  issues: z.array(z.string()),
  totalTrials: z.number().int().nonnegative(),
  uniqueTasks: z.number().int().nonnegative(),
  minAttemptsPerTask: z.number().int().nonnegative(),
  maxAttemptsPerTask: z.number().int().nonnegative(),
  missingTrajectories: z.number().int().nonnegative(),
  erroredTrials: z.number().int().nonnegative(),
  unscoredTrials: z.number().int().nonnegative(),
});
export type SubmissionAudit = z.infer<typeof submissionAuditSchema>;

export const jobSummarySchema = z.strictObject({
  name: z.string(),
  dir: z.string(),
  modifiedAt: z.number(),
  dataset: z.string().nullable(),
  agent: z.string().nullable(),
  model: z.string().nullable(),
  environment: z.string().nullable(),
  totalTrials: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
  accuracy: z.number().nullable(),
  totalCostUsd: z.number().nullable(),
  totalTokens: z.number().int().nonnegative().nullable(),
  audit: submissionAuditSchema,
});
export type JobSummary = z.infer<typeof jobSummarySchema>;

export const jobDetailSchema = jobSummarySchema.extend({
  trials: z.array(trialSummarySchema),
});
export type JobDetail = z.infer<typeof jobDetailSchema>;

export const taskComparisonSchema = z.strictObject({
  taskName: z.string(),
  baselineRate: z.number().nullable(),
  candidateRate: z.number().nullable(),
  delta: z.number().nullable(),
  outcome: z.enum(["improved", "regressed", "tied", "incomplete"]),
  baselineTrials: z.number().int().nonnegative(),
  candidateTrials: z.number().int().nonnegative(),
});

export const jobComparisonSchema = z.strictObject({
  baseline: jobSummarySchema,
  candidate: jobSummarySchema,
  sharedTasks: z.number().int().nonnegative(),
  improved: z.number().int().nonnegative(),
  regressed: z.number().int().nonnegative(),
  tied: z.number().int().nonnegative(),
  accuracyDelta: z.number().nullable(),
  costDeltaUsd: z.number().nullable(),
  tasks: z.array(taskComparisonSchema),
});
export type JobComparison = z.infer<typeof jobComparisonSchema>;

export const activeProcessSchema = z.strictObject({
  kind: z.enum(["run", "upload"]),
  label: z.string(),
  startedAt: z.number(),
  running: z.boolean(),
  exitCode: z.number().nullable(),
  output: z.string(),
});
export type ActiveProcess = z.infer<typeof activeProcessSchema>;

export const InspectEnvironment = defineCall(ns.name("env.inspect"), {
  scope: "plugin",
  input: z.null(),
  output: z.strictObject({
    harborAvailable: z.boolean(),
    harborVersion: z.string().nullable(),
    jobsDir: z.string(),
    pythonAgentDir: z.string(),
    active: activeProcessSchema.nullable(),
  }),
});

export const ListJobs = defineCall(ns.name("jobs.list"), {
  scope: "plugin",
  input: z.null(),
  output: z.array(jobSummarySchema),
});

export const ReadJob = defineCall(ns.name("jobs.read"), {
  scope: "plugin",
  input: z.strictObject({ name: z.string().min(1) }),
  output: jobDetailSchema.nullable(),
});

export const CompareJobs = defineCall(ns.name("jobs.compare"), {
  scope: "plugin",
  input: z.strictObject({ baseline: z.string().min(1), candidate: z.string().min(1) }),
  output: jobComparisonSchema,
});

export const StartJob = defineCall(ns.name("jobs.start"), {
  scope: "plugin",
  input: z.strictObject({
    targetKind: z.enum(["dataset", "task"]),
    target: z.string().trim().min(1),
    environment: z.enum(["docker", "modal", "daytona", "e2b"]).default("docker"),
    model: z.string().trim().min(1),
    thinking: thinkingSchema.nullable().default(null),
    role: z.string().trim().min(1).default("general"),
    attempts: z.number().int().min(1).max(20).default(1),
    concurrency: z.number().int().min(1).max(64).default(1),
    jobName: z.string().trim().optional(),
    creations: z.array(z.string().trim().min(1)).default([]),
  }),
  output: activeProcessSchema,
});

export const StopJob = defineCall(ns.name("jobs.stop"), {
  scope: "plugin",
  input: z.null(),
  output: z.null(),
});

export const UploadJob = defineCall(ns.name("jobs.upload"), {
  scope: "plugin",
  input: z.strictObject({ name: z.string().min(1), isPublic: z.boolean().default(true) }),
  output: activeProcessSchema,
});
