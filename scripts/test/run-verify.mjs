import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runCheck } from '../workspace/check.mjs';
import { parseCheckOptions } from '../workspace/check-plan.mjs';
import { nodeRuntime } from '../workspace/node-runtime.mjs';

const workspace = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');

export const verifyHelp = `Единый детерминированный verify-раннер (эпик epic-harness, story #8 part 1):
  node scripts/test/run-verify.mjs [--tooling | --package <id>... | --step <шаг>...] [--timeout-ms <мс>]

  --help, -h: справка без запуска.

Договор:
  - Node-гейт: если текущий процесс — не стабильный Node 24 проекта (node-runtime.mjs, .nvmrc=24),
    раннер перечисляет себя этим Node и наследует exit code; без Node 24 — явная ошибка.
  - Сьюты: по умолчанию полный план check-plan.mjs (единственный источник списков),
    --tooling — фиксированный tooling-набор из check-tooling-tests.json.
  - Отчёт: полный машиночитаемый отчёт — .run/check/<uuid>/report.json (check schemaVersion 3);
    stdout — ровно один JSON-саммари neurocenter-verify/v1; логи шагов — в stderr и лог-файлы.
  - --timeout-ms <мс>: время на шаг (по умолчанию 600000). На загруженном хосте полный
    tooling-сьют занимает больше 10 минут — поднять до 1800000.
  - Exit code: 0 — passed; 1 — failed; 130/143 — отмена (SIGINT/SIGTERM).`;

/** Компактный машиночитаемый саммари поверх полного отчёта check (report.json). */
export function verifySummary(report) {
    const durationMs =
        report.startedAt && report.finishedAt ? Date.parse(report.finishedAt) - Date.parse(report.startedAt) : null;
    return {
        schema: 'neurocenter-verify/v1',
        success: report.success,
        state: report.state,
        failure: report.failure ?? null,
        node: report.node ?? null,
        suite: report.selection?.tooling ? 'tooling' : 'full',
        report: report.report ?? null,
        startedAt: report.startedAt ?? null,
        finishedAt: report.finishedAt ?? null,
        durationMs,
        steps: report.steps.map((step) => ({
            name: step.name,
            ok: step.ok,
            failure: step.failure?.code ?? (step.reportError ? 'TEST_REPORT_FAILED' : null),
            tests: step.tests ?? null,
            log: step.log ?? null,
            durationMs: step.durationMs ?? null,
        })),
    };
}

/** Селекторы раннера до селекторов check: --timeout-ms (время на шаг). */
export function parseVerifyArgs(args) {
    let timeoutMs;
    const rest = [];
    for (let index = 0; index < args.length; index++) {
        if (args[index] !== '--timeout-ms') {
            rest.push(args[index]);
            continue;
        }
        const value = args[++index];
        if (!/^\d+$/.test(value ?? '') || Number(value) < 1000)
            throw new Error('--timeout-ms: целые миллисекунды, не меньше 1000. --help');
        if (timeoutMs !== undefined) throw new Error('--timeout-ms указан дважды. --help');
        timeoutMs = Number(value);
    }
    return { timeoutMs, args: rest };
}

export async function main(
    args,
    { root = workspace, output = process.stderr, errorOutput = process.stderr, stdout = process.stdout } = {},
) {
    let timeoutMs, checkArgs;
    try {
        ({ timeoutMs, args: checkArgs } = parseVerifyArgs(args));
    } catch (error) {
        errorOutput.write(error.message + '\n');
        return 1;
    }
    if (checkArgs.length === 1 && ['--help', '-h'].includes(checkArgs[0])) {
        output.write(verifyHelp + '\n');
        return 0;
    }
    const options = parseCheckOptions(checkArgs);
    if (options.help) {
        output.write(verifyHelp + '\n');
        return 0;
    }
    // Node-гейт: стабильный Node 24 проекта; не он — детерминированный re-exec.
    let runtime;
    try {
        runtime = nodeRuntime(process.env);
    } catch (error) {
        errorOutput.write(error.message + '\n');
        return 1;
    }
    if (path.resolve(process.execPath) !== path.resolve(runtime.node)) {
        const child = spawnSync(runtime.node, [fileURLToPath(import.meta.url), ...args], {
            env: runtime.env,
            stdio: 'inherit',
        });
        if (child.error) {
            errorOutput.write(child.error.message + '\n');
            return 1;
        }
        return child.status ?? 1;
    }
    const controller = new AbortController(),
        interrupt = () => controller.abort('SIGINT'),
        terminate = () => controller.abort('SIGTERM');
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', terminate);
    try {
        const result = await runCheck(root, options, {
            signal: controller.signal,
            environment: process.env,
            timeoutMs,
            output,
            errorOutput,
        });
        stdout.write(JSON.stringify(verifySummary(result), null, 2) + '\n');
        if (result.success) return 0;
        if (result.state === 'cancelled') return controller.signal.reason === 'SIGTERM' ? 143 : 130;
        return 1;
    } finally {
        process.off('SIGINT', interrupt);
        process.off('SIGTERM', terminate);
    }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
    try {
        process.exitCode = await main(process.argv.slice(2));
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
