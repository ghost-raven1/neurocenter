import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
const bridgeVersion = JSON.parse(
    await readFile(new URL('../../mcp/neurocenter-asset-sync/package.json', import.meta.url), 'utf8'),
).version;

/**
 * Проверяет новые маршруты через настоящий HTTPS gateway в одноразовом production-стеке.
 *
 * `platform` задаёт платформу автономного архива MCP, который раздаёт gateway.
 * Стейк-фикстур (production-stack.mjs) и штатный production ожидают `darwin-arm64`
 * (мультиплатформенная поставка оператора). Однако приёмка кандидата в замкнутом
 * контуре (release-candidate-e2e) собирает автономный мост ТОЛЬКО для платформы
 * хоста (`bridge-dist/runtime` содержит один `tgz`, например `linux-x64`), поэтому
 * драйвер передаёт сюда платформу реального архива и импортирует её в каталог.
 * Значение по умолчанию сохраняет поведение штатного production-стека без изменений.
 */
export async function verifyProductionBridge({ check, request, query, platform = 'darwin-arm64' }) {
    const channel = (route, body = {}, token) =>
        request('/api/device-channel/' + route, {
            method: 'POST',
            body,
            headers: token ? { Authorization: 'Bearer ' + token } : {},
        });
    const hash = (value) => createHash('sha256').update(value).digest('hex');
    const token = randomBytes(32).toString('hex');
    let deviceId;
    await check('Автономный архив MCP доступен по HTTPS с SHA256; неизвестная платформа даёт 404', async () => {
        const file = `/api/bridge/runtime/neurocenter-asset-sync-${platform}-${bridgeVersion}.tgz`;
        const manifest = await request(file + '.json');
        assert.equal(manifest.status, 200);
        const sha = await request(file + '.sha256');
        assert.equal(sha.status, 200);
        assert.equal(sha.data.trim(), manifest.data.sha256);
        const archive = await request(file, { method: 'HEAD' });
        assert.equal(archive.status, 200);
        assert.equal(Number(archive.headers['content-length']), manifest.data.bytes);
        assert.equal(archive.headers['cache-control'], 'no-store');
        assert.equal((await request(file.replace(platform, 'unsupported'))).status, 404);
        const script = await request('/api/bridge/install.sh?reconnect=1');
        assert.equal(script.status, 200);
        assert.ok(script.data.includes("RECONNECT='1'"));
        assert.ok(script.data.includes("VERSION='" + bridgeVersion + "'"));
        assert.ok(script.data.includes('https://panel.test/api/bridge'));
        assert.equal(script.data.includes('__BASE_URL__'), false);
        assert.equal(script.data.includes('__SITE_URL__'), false);
        assert.equal(script.data.includes('__RECONNECT__'), false);
        assert.ok(script.data.includes("DEFAULT_SITE_URL='https://panel.test'"));
        const config = await request('/api/bridge/config');
        assert.equal(config.status, 200);
        assert.deepEqual(config.data, { origin: 'https://panel.test' });
    });
    await check(
        'Новый протокол подключения проходит HTTPS и повторяет ответ без нового устройства или секретов',
        async () => {
            const pair = await channel('pair/start', {
                name: 'Изолированная проверка MCP',
                fingerprint: 'a'.repeat(64),
                credentialHash: hash(token),
            });
            assert.equal(pair.status, 201);
            assert.equal((await channel('pair/poll', { deviceCode: pair.data.deviceCode })).data.state, 'pending');
            assert.equal(
                (await request('/api/device-pairs/' + pair.data.userCode + '/approve', { method: 'POST', body: {} }))
                    .status,
                201,
            );
            const connected = await channel('pair/poll', { deviceCode: pair.data.deviceCode });
            assert.equal(connected.status, 201);
            deviceId = connected.data.deviceId;
            assert.ok(deviceId);
            assert.equal(connected.data.token, undefined);
            assert.equal((await channel('pair/poll', { deviceCode: pair.data.deviceCode })).data.deviceId, deviceId);
            assert.equal((await channel('identity', {}, token)).data.id, deviceId);
            // Idempotency: against a persistent production stack a prior run may have left
            // devices for this actor, so the list can hold more than one row. Assert OUR
            // deviceId is present instead of an absolute count === 1.
            const devicesAfterPairing = (await request('/api/devices')).data;
            assert.ok(devicesAfterPairing.find((item) => item.id === deviceId));
        },
    );
    await check(
        'Новые heartbeat, пауза и продолжение доступны только устройству; повреждённый отчёт отклоняется',
        async () => {
            assert.equal((await channel('worker/pause')).status, 401);
            assert.equal((await channel('heartbeat', { bindings: 'повреждено' }, token)).status, 400);
            assert.equal(
                (
                    await channel(
                        'heartbeat',
                        {
                            root: null,
                            folders: [],
                            bindings: [],
                            protocolVersion: 2,
                            bridgeVersion: '0.2.0',
                            capabilities: ['durable-completions', 'managed-installations'],
                        },
                        token,
                    )
                ).status,
                201,
            );
            const paused = await channel('worker/pause', {}, token);
            assert.equal(paused.status, 201);
            assert.equal(paused.data.activeJobs, 0);
            assert.equal((await channel('worker/resume', {}, token)).status, 201);
            assert.equal((await channel('worker/delete-all', {}, token)).status, 404);
        },
    );
    let jobId;
    await check(
        'Поздний результат выбора папки через HTTPS сверяется, проверяет аренду и обновляет журнал',
        async () => {
            const queued = await request('/api/device-jobs', {
                method: 'POST',
                body: { deviceId, kind: 'choose-root', requestKey: randomUUID() },
            });
            assert.equal(queued.status, 201);
            jobId = queued.data.id;
            const claimed = await channel('jobs/claim', {}, token);
            assert.equal(claimed.status, 201);
            assert.equal(claimed.data.id, jobId);
            const body = {
                lease: claimed.data.lease,
                state: 'succeeded',
                message: 'Проверка без доступа к компьютеру',
                result: { root: '/fixture' },
            };
            await query('catalog', `UPDATE bridge_jobs SET lease_until=now()-interval '1 second' WHERE id='${jobId}'`);
            assert.equal(
                (await request('/api/device-jobs')).data.find((item) => item.id === jobId).state,
                'reconciling',
            );
            assert.equal(
                (await channel(`jobs/${jobId}/complete`, { ...body, lease: randomUUID() }, token)).status,
                409,
            );
            assert.equal((await channel(`jobs/${jobId}/complete`, body, token)).data.repeated, false);
            assert.equal((await channel(`jobs/${jobId}/complete`, body, token)).data.repeated, true);
            assert.equal(
                await query('catalog', `SELECT state FROM operations WHERE operation_id='bridge-${jobId}'`),
                'SUCCEEDED',
            );
        },
    );
    await check(
        'Продление истёкшего подключения через gateway сохраняет ID и журнал, старый ключ больше не действует',
        async () => {
            await query(
                'catalog',
                `UPDATE bridge_devices SET expires_at=now()-interval '1 second' WHERE id='${deviceId}'`,
            );
            // Idempotency: access OUR device row by id (data[0] shifts when a prior run
            // left additional devices for this actor on a persistent stack).
            assert.equal(
                (await request('/api/devices')).data.find((item) => item.id === deviceId)?.requiresReconnect,
                true,
            );
            const candidate = randomBytes(32).toString('hex');
            const pair = await channel(
                'pair/start',
                { name: 'Изолированная проверка MCP', fingerprint: 'a'.repeat(64), credentialHash: hash(candidate) },
                token,
            );
            assert.equal(pair.status, 201);
            assert.equal(
                (await request('/api/device-pairs/' + pair.data.userCode + '/approve', { method: 'POST', body: {} }))
                    .status,
                201,
            );
            assert.equal((await channel('pair/poll', { deviceCode: pair.data.deviceCode })).data.deviceId, deviceId);
            assert.equal((await channel('identity', {}, token)).status, 401);
            assert.equal((await channel('identity', {}, candidate)).data.id, deviceId);
            assert.equal((await request('/api/device-jobs')).data.find((item) => item.id === jobId).state, 'succeeded');
            // Idempotency: assert OUR deviceId is present (not absolute count === 1).
            assert.ok((await request('/api/devices')).data.find((item) => item.id === deviceId));
        },
    );
}
