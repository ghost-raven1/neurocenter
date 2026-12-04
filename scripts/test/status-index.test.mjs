import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const generator = 'scripts/workspace/status-index.py';

function runIndex(extra = []) {
    const result = spawnSync(process.env.NEUROCENTER_PYTHON || 'python3', [generator, '--root', root, ...extra], {
        cwd: root,
        encoding: 'utf8',
        timeout: 120_000,
    });
    if (result.error) throw result.error;
    return result;
}

test('status-index: машиночитаемый эпик→сторис→статус→commit без парсинга memlog', () => {
    const result = runIndex(['--stdout']);
    assert.equal(result.status, 0, `генератор упал: ${result.stderr}`);
    const index = JSON.parse(result.stdout);

    assert.equal(index.schema, 'status-index/v1');
    assert.equal(typeof index.generatedAt, 'string');
    assert.ok(index.git && /^[0-9a-f]{40}$/.test(index.git.head), 'git head — полный sha');
    assert.ok(Array.isArray(index.epics) && index.epics.length >= 10, 'эпики инициативы в индексе');

    const refs = new Set();
    let done = 0;
    let total = 0;
    for (const epic of index.epics) {
        assert.match(epic.slug, /^epic-/, `slug эпика: ${epic.slug}`);
        assert.ok(epic.id !== undefined, `${epic.slug}: id на месте`);
        assert.ok(Array.isArray(epic.stories), `${epic.slug}: stories — массив`);
        for (const story of epic.stories) {
            total += 1;
            for (const key of ['id', 'type', 'title', 'status', 'state', 'commits'])
                assert.ok(key in story, `сторис ${epic.slug}#${story.id}: нет ключа ${key}`);
            assert.match(story.state, /^(backlog|planned|in-progress|review|done|dropped)$/);
            if (story.state === 'done') done += 1;
            if (/^\d+\.\d+$/.test(story.ref ?? '')) {
                assert.ok(!refs.has(story.ref), `ref ${story.ref} не уникален`);
                refs.add(story.ref);
            }
            assert.ok(Array.isArray(story.commits), `сторис ${story.ref ?? story.id}: commits — массив`);
            for (const sha of story.commits) assert.match(sha, /^[0-9a-f]{40}$/);
        }
    }
    assert.equal(index.counts.total, total, 'counts.total совпадает с числом сторис');
    assert.equal(done, index.counts.done, 'counts.done совпадает с числом done-сторис');
    const stateSum = Object.entries(index.counts)
        .filter(([key]) => key !== 'total')
        .reduce((sum, [, count]) => sum + count, 0);
    assert.equal(stateSum, total, 'сумма по states = total (partition)');

    // Якорь: done-сторис атрибутирован коммитами — раньше это требовало парсинга .memlog.md.
    const trust = index.epics.find((e) => e.slug === 'epic-trust-device-catalog');
    assert.ok(trust, 'epic-trust-device-catalog в индексе');
    const doneStory = trust.stories.find((s) => s.ref === '2.7');
    assert.ok(doneStory, 'сторис 2.7 в индексе');
    assert.equal(doneStory.state, 'done');
    assert.ok(doneStory.commits.length > 0, '2.7 атрибутирован коммитами');

    // REL-01 (1.13): приёмка GO, тикет закрывается после мержа harness-веток.
    const baseline = index.epics.find((e) => e.slug === 'epic-release-baseline');
    assert.ok(baseline, 'epic-release-baseline в индексе');
    const rel01 = baseline.stories.find((s) => s.ref === '1.13');
    assert.ok(rel01, 'сторис 1.13 (REL-01) в индексе');
    assert.ok(['in-progress', 'done'].includes(rel01.state), `1.13: state=${rel01.state}`);
    assert.ok(rel01.commits.length > 0, '1.13 атрибутирован коммитами');
});

test('status-index: --no-git остаётся машиночитаемым (статический режим)', () => {
    const result = runIndex(['--stdout', '--no-git']);
    assert.equal(result.status, 0, `генератор упал: ${result.stderr}`);
    const index = JSON.parse(result.stdout);
    assert.equal(index.schema, 'status-index/v1');
    assert.equal(index.git.commitCount, 0);
    for (const epic of index.epics)
        for (const story of epic.stories) {
            assert.deepEqual(story.commits, []);
            assert.equal(story.lastCommit, null);
        }
});
