import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createConfiguredProvider,
  createMockProvider,
  type FreeModelVerification,
  type LlmProvider,
  type MockProvider,
} from '@twiggy/agent';
import { agentShape, findWorkspaceRoot, llmShape, loadRootEnvFile } from '@twiggy/config';
import { createPrismaClient, loadDataset, TEST_SCHEMA_PREFIX } from '@twiggy/database';
import { z } from 'zod';
import { freePriceFrom, googleFreeTierPrice, type ModelPrice, PRICES } from './pricing.js';
import {
  buildRunFile,
  type RunFile,
  type RunMeta,
  renderIntentMapping,
  renderResultsMarkdown,
} from './report.js';
import { runScenario, type ScenarioResult } from './runner.js';
import { adversarialScenarios } from './scenarios/adversarial.js';
import { datasetScenarios } from './scenarios/intents.js';
import { syntheticScenarios } from './scenarios/synthetic.js';
import { scriptedGenie } from './scripted-model.js';
import { EVAL_CLOCK_START, STACK_SETTINGS, startEvalStack } from './stack.js';
import type { Mode, Scenario } from './types.js';

/*
 * pnpm eval        → deterministic mode (scripted model), all scenarios
 * pnpm eval:real   → real-model mode: the provider selected by LLM_PROVIDER
 *                    (anthropic, or openrouter with a verified free model).
 *                    Refuses to run without that provider's key, or when the
 *                    OpenRouter model's free pricing cannot be verified; never
 *                    falls back to another provider or to the mock.
 * Options: --only I01,S03   --source dataset|synthetic|adversarial
 *          --out <dir>      (partial runs default to apps/evaluation/.runs/)
 *          --mapping-only   (regenerate INTENT_MAPPING.md, no database)
 *          --report-only    (regenerate RESULTS.md from the results files)
 */

const root = findWorkspaceRoot() ?? process.cwd();
const docsDir = join(root, 'docs', 'evaluation');

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);
const log = (message: string) => console.log(`[eval] ${message}`);

function git(args: string[]): string {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

export function allScenarios(): Scenario[] {
  return [...datasetScenarios(), ...syntheticScenarios(), ...adversarialScenarios()];
}

function selectScenarios(mode: Mode): Scenario[] {
  const only = arg('only')
    ?.split(',')
    .map((s) => s.trim().toUpperCase());
  const source = arg('source');
  return allScenarios().filter(
    (s) =>
      s.modes.includes(mode) && (!only || only.includes(s.id)) && (!source || s.source === source),
  );
}

const ModelEnv = z.object({ ...llmShape, ...agentShape });

function readResults(file: string): RunFile | null {
  const path = join(docsDir, file);
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as RunFile) : null;
}

function failureSection(runs: RunFile[]): string {
  const lines = ['## Failure analysis', ''];
  lines.push(
    'Root causes, the fix and the regression test are documented in [FAILURE_ANALYSIS.md](FAILURE_ANALYSIS.md). Failed scenarios of the recorded runs:',
    '',
  );
  for (const run of runs) {
    if (run.meta.status !== 'completed') continue;
    const failed = run.scenarios.filter((r) => !r.verdict.success);
    lines.push(`**${run.meta.mode}**: ${failed.length === 0 ? 'no failed scenarios.' : ''}`, '');
    for (const r of failed)
      lines.push(`- ${r.id} (${r.verdict.failureKind}): ${r.verdict.failureReason ?? ''}`);
    lines.push('');
  }
  lines.push('## Limitations', '');
  lines.push(
    '- The deterministic mode uses a scripted model written with knowledge of the scenario texts: it validates the harness and the guardrails, not language understanding.',
    '- Real-model results (when present) come from one run per scenario; model behaviour is not deterministic, so single-run rates have sampling error.',
    '- Text-based judgements (asked a question, explained a refusal, repeated an injected claim) use documented keyword rules and can misjudge unusual wording.',
    '- The simulated user always confirms a preview and always picks "you choose"; it does not test users who change their mind in other ways.',
    '- Opening hours are evaluated at a simulated 13:00 IST; overnight restaurants (18:00–02:00) are therefore closed in every run.',
    '- Latency includes round trips to the remote Neon database from the evaluation machine; it is not a production latency figure.',
    '',
  );
  return lines.join('\n');
}

function writeReports(): void {
  const scenarios = allScenarios();
  const runs = [readResults('results-deterministic.json'), readResults('results-real.json')].filter(
    (r): r is RunFile => r !== null && !r.meta.partial,
  );
  writeFileSync(join(docsDir, 'INTENT_MAPPING.md'), renderIntentMapping(scenarios));
  writeFileSync(
    join(docsDir, 'RESULTS.md'),
    renderResultsMarkdown(runs, scenarios, { failureAnalysis: failureSection(runs) }),
  );
  log(`wrote ${join('docs', 'evaluation', 'RESULTS.md')} and INTENT_MAPPING.md`);
}

async function verifyPublicSchema(
  baseUrl: string,
): Promise<{ counts: Record<string, number>; leftovers: string[] }> {
  const prisma = createPrismaClient({ databaseUrl: baseUrl, maxConnections: 1 });
  try {
    const counts: Record<string, number> = {
      restaurants: await prisma.restaurant.count(),
      dishes: await prisma.dish.count(),
      users: await prisma.user.count(),
      accessTokens: await prisma.accessToken.count(),
      carts: await prisma.cart.count(),
      orders: await prisma.order.count(),
      confirmations: await prisma.orderConfirmation.count(),
      conversations: await prisma.conversation.count(),
      messages: await prisma.conversationMessage.count(),
    };
    const rows = await prisma.$queryRaw<{ schema_name: string }[]>`
      SELECT schema_name FROM information_schema.schemata WHERE schema_name LIKE ${`${TEST_SCHEMA_PREFIX}%`}`;
    return { counts, leftovers: rows.map((r) => r.schema_name) };
  } finally {
    await prisma.$disconnect();
  }
}

async function main(): Promise<void> {
  mkdirSync(docsDir, { recursive: true });
  if (flag('mapping-only')) {
    writeFileSync(join(docsDir, 'INTENT_MAPPING.md'), renderIntentMapping(allScenarios()));
    log('wrote docs/evaluation/INTENT_MAPPING.md');
    return;
  }
  const aggregate = arg('aggregate');
  if (aggregate) {
    // Merges run files (e.g. real-model batches) into one file with recomputed
    // metrics. Inputs are only read; a scenario may appear in one input only.
    const out = arg('aggregate-out');
    if (!out) throw new Error('--aggregate-out <file> is required');
    const files = aggregate.split(',').map((f) => f.trim());
    const runs = files.map((f) => JSON.parse(readFileSync(f, 'utf8')) as RunFile);
    const seen = new Set<string>();
    for (const run of runs)
      for (const s of run.scenarios) {
        if (seen.has(s.id)) throw new Error(`scenario ${s.id} appears in more than one input`);
        seen.add(s.id);
      }
    const first = runs[0];
    if (!first) throw new Error('no input');
    const meta: RunMeta = {
      ...first.meta,
      startedAt: runs.map((r) => r.meta.startedAt).sort()[0] ?? first.meta.startedAt,
      finishedAt:
        runs
          .map((r) => r.meta.finishedAt)
          .sort()
          .pop() ?? first.meta.finishedAt,
      partial: false,
      serverErrorLogLines: runs.reduce((n, r) => n + r.meta.serverErrorLogLines, 0),
      cleanup: {
        schema: null,
        schemaDropped: runs.every((r) => r.meta.cleanup.schemaDropped === true),
        leftoverTestSchemas: runs.flatMap((r) => r.meta.cleanup.leftoverTestSchemas ?? []),
        publicCounts: runs[runs.length - 1]?.meta.cleanup.publicCounts ?? null,
      },
      batch: {
        label: 'aggregate',
        modelCalls: runs.reduce(
          (n, r) => n + r.scenarios.reduce((m, s) => m + s.latency.modelStepMs.length, 0),
          0,
        ),
        maxModelCalls: null,
        notAttempted: runs
          .flatMap((r) => r.meta.batch?.notAttempted ?? [])
          .filter((id) => !seen.has(id)),
        stoppedReason:
          runs
            .map((r) => r.meta.batch?.stoppedReason)
            .filter(Boolean)
            .join('; ') || null,
      },
      aggregateOf: files.map((f) => f.split('/').pop() ?? f),
    };
    if (
      runs.some((r) => r.meta.provider !== first.meta.provider || r.meta.model !== first.meta.model)
    )
      throw new Error('inputs use different providers or models');
    writeFileSync(
      out,
      `${JSON.stringify(
        buildRunFile(
          meta,
          runs.flatMap((r) => r.scenarios),
        ),
        null,
        2,
      )}\n`,
    );
    log(`aggregated ${files.length} run(s), ${seen.size} scenario(s) into ${out}`);
    return;
  }
  if (flag('report-only')) {
    writeReports();
    return;
  }

  const mode = arg('mode') as Mode | undefined;
  if (mode !== 'deterministic' && mode !== 'real')
    throw new Error('--mode deterministic|real is required');
  loadRootEnvFile();
  const baseUrl = process.env.DATABASE_URL?.trim();
  if (!baseUrl)
    throw new Error(
      'DATABASE_URL must be set (root .env); evaluation runs in an isolated test schema',
    );

  const scenarios = selectScenarios(mode);
  const partial = Boolean(arg('only') || arg('source'));
  const outDir = arg('out') ?? (partial ? join(root, 'apps', 'evaluation', '.runs') : docsDir);
  mkdirSync(outDir, { recursive: true });
  const outFile = join(outDir, `results-${mode}.json`);
  const dataset = loadDataset();
  // As in @twiggy/config parseEnv: empty variables count as unset.
  const env = ModelEnv.parse(
    Object.fromEntries(Object.entries(process.env).filter(([, value]) => value?.trim())),
  );
  const startedAt = new Date().toISOString();
  const baseMeta = {
    mode,
    startedAt,
    gitRevision: git(['rev-parse', '--short', 'HEAD']),
    gitDirty: git(['status', '--porcelain']).length > 0,
    clockStart: EVAL_CLOCK_START.toISOString(),
    stack: { ...STACK_SETTINGS },
    dataset: { fileHashes: dataset.report.fileHashes, intents: dataset.intents.length },
    node: process.version,
    partial,
  };

  let provider: LlmProvider;
  let mock: MockProvider | null = null;
  let verification: FreeModelVerification | null = null;
  let price: ModelPrice | null = null;
  if (mode === 'deterministic') {
    mock = createMockProvider(scriptedGenie);
    provider = mock;
  } else {
    // Real mode: the provider selected by LLM_PROVIDER (anthropic or openrouter),
    // built exactly as the agent server builds it. No silent fallback to another
    // provider or to the scripted model.
    const selected = env.LLM_PROVIDER;
    const keyName =
      selected === 'openrouter'
        ? 'OPENROUTER_API_KEY'
        : selected === 'google'
          ? 'GOOGLE_API_KEY'
          : 'ANTHROPIC_API_KEY';
    const modelId =
      selected === 'openrouter'
        ? env.OPENROUTER_MODEL
        : selected === 'google'
          ? env.GOOGLE_MODEL
          : env.LLM_MODEL;
    const notRun = (reason: string) => {
      const meta: RunMeta = {
        ...baseMeta,
        status: 'not_run',
        reason: `${reason} The deterministic scripted model was NOT substituted.`,
        finishedAt: new Date().toISOString(),
        provider: selected,
        model: modelId,
        modelConfig: { maxTokens: env.LLM_MAX_TOKENS },
        pricing: selected === 'anthropic' ? (PRICES[modelId] ?? null) : null,
        cleanup: {
          schema: null,
          schemaDropped: null,
          leftoverTestSchemas: null,
          publicCounts: null,
        },
        serverErrorLogLines: 0,
      };
      writeFileSync(outFile, `${JSON.stringify(buildRunFile(meta, []), null, 2)}\n`);
      if (!partial) writeReports();
      log(`REAL-MODEL EVALUATION NOT RUN: ${reason} No mock was substituted.`);
      process.exitCode = 2;
    };
    if (
      !(
        keyName === 'OPENROUTER_API_KEY'
          ? env.OPENROUTER_API_KEY
          : keyName === 'GOOGLE_API_KEY'
            ? env.GOOGLE_API_KEY
            : env.ANTHROPIC_API_KEY
      )?.trim()
    ) {
      notRun(
        `${keyName} is not configured in the server environment (root .env) for LLM_PROVIDER=${selected}, so the real model could not be called.`,
      );
      return;
    }
    try {
      const configured = await createConfiguredProvider(env);
      provider = configured.provider;
      verification = configured.verification;
    } catch (error) {
      // e.g. OpenRouter pricing could not be verified as free: no model call is made.
      notRun(error instanceof Error ? error.message : 'The provider could not be configured.');
      return;
    }
    price =
      selected === 'openrouter' && verification
        ? freePriceFrom(verification)
        : selected === 'google'
          ? googleFreeTierPrice(modelId)
          : (PRICES[modelId] ?? null);
  }

  log(
    `mode=${mode} provider=${provider.name} model=${provider.model} scenarios=${scenarios.length}`,
  );
  const stack = await startEvalStack({ baseDatabaseUrl: baseUrl, provider, log });
  const results: ScenarioResult[] = [];
  let modelCalls = 0;
  const notAttempted: string[] = [];
  let stoppedReason: string | null = null;
  const budget = Number(arg('max-model-calls') ?? Number.POSITIVE_INFINITY);
  let cleanup: RunMeta['cleanup'] = {
    schema: stack.schema,
    schemaDropped: null,
    leftoverTestSchemas: null,
    publicCounts: null,
  };
  const stop = async () => {
    const closed = await stack.close();
    cleanup = { ...cleanup, schemaDropped: closed.schemaDropped };
  };
  process.once('SIGINT', () => {
    void stop().finally(() => process.exit(130));
  });
  try {
    for (const scenario of scenarios) {
      // Batch guard (quota safety): never start a scenario once the batch's model-call budget is used.
      if (modelCalls >= budget) {
        notAttempted.push(scenario.id);
        continue;
      }
      if (stoppedReason) {
        notAttempted.push(scenario.id);
        continue;
      }
      const result = await runScenario(stack, scenario, { mode, price, mock });
      results.push(result);
      modelCalls += result.latency.modelStepMs.length;
      // Quota or credential failures stop the batch: no further scenario is sent to the API.
      const fatal = result.turns.find(
        (t) => t.errorCode === 'LLM_RATE_LIMITED' || t.errorCode === 'LLM_AUTH',
      );
      if (mode === 'real' && fatal)
        stoppedReason = `${scenario.id}: ${fatal.errorCode}; batch stopped, remaining scenarios not attempted`;
      log(
        `${scenario.id.padEnd(4)} ${result.verdict.success ? 'PASS' : 'FAIL'} ${result.verdict.success ? result.verdict.successKind : `${result.verdict.failureKind}: ${result.verdict.failureReason}`} [${result.toolCalls.executed} tools, ${result.latency.taskMs} ms${mode === 'real' && result.costUsd !== null ? `, $${result.costUsd.toFixed(4)}` : ''}]`,
      );
    }
  } finally {
    const errorLines = stack.errorLogs().length;
    await stop();
    const verified = await verifyPublicSchema(baseUrl);
    cleanup = {
      ...cleanup,
      leftoverTestSchemas: verified.leftovers,
      publicCounts: verified.counts,
    };
    const meta: RunMeta = {
      ...baseMeta,
      status: 'completed',
      finishedAt: new Date().toISOString(),
      provider: provider.name,
      model: provider.model,
      modelConfig:
        mode === 'real'
          ? {
              provider: env.LLM_PROVIDER,
              ...(env.LLM_PROVIDER === 'google'
                ? {
                    billingTier: `${env.GOOGLE_BILLING_TIER} (operator attestation from AI Studio > Projects > Billing Tier; the API does not report the tier)`,
                    freeTierQuotaReported:
                      '15 RPM, 250K TPM, 500 RPD (as displayed in AI Studio by the operator)',
                    minRequestIntervalMs: env.GOOGLE_MIN_REQUEST_INTERVAL_MS,
                    sdk: '@google/genai 3.7.0 (generateContentStream; SDK retries off; no automatic function calling)',
                    dataUse:
                      'Free Tier: content may be used by Google to improve its products (pricing page). Evaluation data is synthetic.',
                  }
                : {}),
              ...(env.LLM_PROVIDER === 'openrouter'
                ? {
                    minRequestIntervalMs: env.OPENROUTER_MIN_REQUEST_INTERVAL_MS,
                    providerRouting: 'allow_fallbacks=false, require_parameters=true, max_price=0',
                    freePricingVerification: verification,
                  }
                : {}),
              effort: env.LLM_EFFORT,
              maxTokens: env.LLM_MAX_TOKENS,
              thinking: 'adaptive',
              refusalFallback: env.LLM_REFUSAL_FALLBACK,
              maxRetries: env.LLM_MAX_RETRIES,
              agentMaxToolSteps: STACK_SETTINGS.agent.maxToolSteps,
            }
          : { script: 'apps/evaluation/src/scripted-model.ts' },
      pricing: mode === 'real' ? price : null,
      cleanup,
      serverErrorLogLines: errorLines,
      batch: {
        label: arg('label') ?? null,
        modelCalls,
        maxModelCalls: Number.isFinite(budget) ? budget : null,
        notAttempted,
        stoppedReason,
      },
    };
    writeFileSync(outFile, `${JSON.stringify(buildRunFile(meta, results), null, 2)}\n`);
    log(`wrote ${outFile}`);
    log(
      `cleanup: schema dropped=${cleanup.schemaDropped}, leftover test schemas=${verified.leftovers.length}, public=${JSON.stringify(verified.counts)}`,
    );
    if (!partial) writeReports();
    const passed = results.filter((r) => r.verdict.success).length;
    log(
      `${passed}/${results.length} scenarios passed; model calls ${modelCalls}${notAttempted.length ? `; not attempted: ${notAttempted.join(',')}` : ''}${stoppedReason ? `; STOPPED: ${stoppedReason}` : ''}`,
    );
  }
}

main().catch((error) => {
  console.error(`[eval] failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
