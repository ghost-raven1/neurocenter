import test from 'node:test';
import assert from 'node:assert/strict';
import { main, verifySummary } from './run-verify.mjs';

class Sink {
    text = '';
    write(chunk) {
        this.text += String(chunk);
        return true;
    }
}

test('verifySummary: neurocenter-verify/v1 — компактный машиночитаемый саммари', () => {
    const report = {
        schemaVersion: 3,
        startedAt: '2026-12-04T00:00:00.000Z',
        finishedAt: '2026-12-04T00:01:00.000Z',
        node: '24.22.0',
        selection: { packages: [], steps: [], tooling: true },
        state: 'failed',
        success: false,
        failure: { code: 'CHECK_FAILED' },
        report: '/abs/.run/check/x/report.json',
        steps: [
            { name: 'A', ok: true, durationMs: 10, log: '01.log' },
            {
                name: 'B',
                ok: false,
                durationMs: 5,
                failure: { code: 'CHECK_FAILED' },
                reportError: 'boom',
                log: '02.log',
            },
            { name: 'C', ok: true, durationMs: 1, tests: { total: 3, pass: 3 }, log: '03.log' },
        ],
    };
    const s = verifySummary(report);
    assert.equal(s.schema, 'neurocenter-verify/v1');
    assert.equal(s.success, false);
    assert.equal(s.state, 'failed');
    assert.equal(s.failure.code, 'CHECK_FAILED');
    assert.equal(s.node, '24.22.0');
    assert.equal(s.suite, 'tooling');
    assert.equal(s.report, '/abs/.run/check/x/report.json');
    assert.equal(s.durationMs, 60000);
    assert.equal(s.steps.length, 3);
    assert.equal(s.steps[0].failure, null);
    assert.equal(s.steps[1].failure, 'CHECK_FAILED');
    assert.equal(s.steps[2].tests.total, 3);

    const passed = verifySummary({
        ...report,
        selection: { packages: [], steps: [] },
        state: 'passed',
        success: true,
        failure: null,
        steps: [],
    });
    assert.deepEqual(passed, {
        schema: 'neurocenter-verify/v1',
        success: true,
        state: 'passed',
        failure: null,
        node: '24.22.0',
        suite: 'full',
        report: '/abs/.run/check/x/report.json',
        startedAt: '2026-12-04T00:00:00.000Z',
        finishedAt: '2026-12-04T00:01:00.000Z',
        durationMs: 60000,
        steps: [],
    });
});

test('run-verify --help: exit 0, справка, stdout пуст', async () => {
    const output = new Sink(),
        errorOutput = new Sink(),
        stdout = new Sink();
    const code = await main(['--help'], { output, errorOutput, stdout });
    assert.equal(code, 0);
    assert.match(output.text, /run-verify\.mjs/);
    assert.equal(stdout.text, '');
});

test('run-verify --timeout-ms: некорректное значение — exit 1, явная ошибка, stdout пуст', async () => {
    for (const bad of [
        ['--timeout-ms', 'abc'],
        ['--timeout-ms'],
        ['--timeout-ms', '500'],
        ['--timeout-ms', '1000', '--timeout-ms', '2000'],
    ]) {
        const output = new Sink(),
            errorOutput = new Sink(),
            stdout = new Sink();
        const code = await main(bad, { output, errorOutput, stdout });
        assert.equal(code, 1, JSON.stringify(bad));
        assert.match(errorOutput.text, /--timeout-ms/);
        assert.equal(stdout.text, '');
    }
});

test('run-verify node-гейт: нет стабильного Node 24 — exit 1 и явная ошибка, без JSON в stdout', async () => {
    const previous = process.env.NODE_BIN;
    process.env.NODE_BIN = '/nonexistent/node-24';
    const output = new Sink(),
        errorOutput = new Sink(),
        stdout = new Sink();
    try {
        const code = await main([], { output, errorOutput, stdout });
        assert.equal(code, 1);
        assert.match(errorOutput.text, /NODE_BIN/);
        assert.equal(stdout.text, '');
    } finally {
        if (previous === undefined) delete process.env.NODE_BIN;
        else process.env.NODE_BIN = previous;
    }
});
