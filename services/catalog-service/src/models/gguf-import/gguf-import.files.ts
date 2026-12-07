import { ConflictException } from '@nestjs/common';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Parser, type ReadEntry } from 'tar';
import { UploadFiles } from '../../source-upload/source-upload.files';

/** Streamed GGUF storage uses the same UUID-only, nofollow boundary as tool-source storage. */
export class GgufImportFiles extends UploadFiles {
    async digest(
        id: string,
        bytes: number,
        expected?: string | null,
        check: () => Promise<void> = async () => {},
        checkIntervalMs = 1000,
    ): Promise<string> {
        const file = await fs.open(this.filename(id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            const before = await file.stat();
            if (!before.isFile() || before.nlink !== 1 || before.size !== bytes || (before.mode & 0o222) !== 0)
                throw new ConflictException('Сохранённый GGUF изменён или недоступен.');
            const hash = createHash('sha256');
            let received = 0,
                lastCheck = 0;
            for await (const chunk of file.createReadStream({ autoClose: false })) {
                received += chunk.length;
                if (received > bytes) throw new ConflictException('Размер GGUF изменился.');
                hash.update(chunk);
                if (Date.now() - lastCheck >= checkIntervalMs) {
                    lastCheck = Date.now();
                    await check();
                }
            }
            const after = await file.stat(),
                sha256 = hash.digest('hex');
            if (
                received !== bytes ||
                (expected && sha256 !== expected) ||
                before.ino !== after.ino ||
                before.size !== after.size ||
                before.mtimeMs !== after.mtimeMs ||
                after.nlink !== 1
            )
                throw new ConflictException('SHA-256 GGUF изменился.');
            return sha256;
        } finally {
            await file.close();
        }
    }
    async receiveGguf(
        input: Readable,
        id: string,
        token: string,
        bytes: number,
        expected: string | null,
        signal: AbortSignal,
        check: () => Promise<void>,
        checkIntervalMs: number,
    ): Promise<string> {
        const filename = this.partial(id, token),
            hash = createHash('sha256');
        let received = 0,
            lastCheck = 0;
        try {
            await pipeline(
                input,
                new Transform({
                    transform(chunk: Buffer, _encoding, done) {
                        received += chunk.length;
                        if (received > bytes) {
                            done(new ConflictException('GGUF превышает заявленный размер.'));
                            return;
                        }
                        hash.update(chunk);
                        if (Date.now() - lastCheck >= checkIntervalMs) {
                            lastCheck = Date.now();
                            void check().then(() => done(null, chunk), done);
                        } else done(null, chunk);
                    },
                }),
                createWriteStream(filename, { flags: 'wx', mode: 0o600 }),
                { signal },
            );
            const digest = hash.digest('hex');
            if (received !== bytes || (expected && digest !== expected))
                throw new ConflictException('Поток GGUF оборвался или SHA-256 не совпала. Повторите тот же файл.');
            const handle = await fs.open(filename, constants.O_RDWR | constants.O_NOFOLLOW);
            try {
                await handle.chmod(0o400);
                await handle.sync();
            } finally {
                await handle.close();
            }
            await check();
            await fs.rename(filename, this.filename(id));
            const directory = await fs.open(this.root, 'r');
            try {
                await directory.sync();
            } finally {
                await directory.close();
            }
            return digest;
        } finally {
            await fs.rm(filename, { force: true });
        }
    }

    /**
     * FR-601 E1: .tar.gz-обёртка ровно над одним GGUF (OQ-2: один верхнеуровневый
     * .gguf-файл, без вложенных путей и служебных записей). Архив уже лежит в
     * filename(id) (предыдущий digest его сверил); здесь извлекаем член в partial,
     * считаем SHA-256 извлечённого GGUF и атомарно заменяем архив извлечённым
     * файлом (архив-обёртка не хранится; SHA архива — провенанс в metadata).
     * Размер извлечённого GGUF ограничен maximumBytes (продукт-лимит GGUF).
     */
    async extractGgufFromArchive(
        id: string,
        maximumBytes: number,
        signal: AbortSignal,
        check: () => Promise<void>,
        checkIntervalMs: number,
    ): Promise<{ sha256: string; bytes: number }> {
        const archive = this.filename(id),
            target = this.partial(id, 'gguf-extract'),
            hash = createHash('sha256');
        let bytes = 0,
            fileMembers = 0,
            lastCheck = 0,
            parserEnded = false,
            outFinished = false;
        const message =
                'Архив должен содержать ровно один верхнеуровневый GGUF-файл без вложенных путей и служебных записей.',
            hashStream = new Transform({
                transform(chunk: Buffer, _encoding, done) {
                    bytes += chunk.length;
                    if (bytes > maximumBytes) {
                        parser.abort(new ConflictException('Извлечённый GGUF превышает настроенный размер.'));
                        return;
                    }
                    hash.update(chunk);
                    if (Date.now() - lastCheck >= checkIntervalMs) {
                        lastCheck = Date.now();
                        void check().then(
                            () => done(null, chunk),
                            (error) => parser.abort(error instanceof Error ? error : new Error(String(error))),
                        );
                    } else done(null, chunk);
                },
            }),
            out = createWriteStream(target, { flags: 'wx', mode: 0o600 }),
            stream = createReadStream(archive, { signal }),
            parser = new Parser({ strict: true, maxMetaEntrySize: 16 * 1024 });
        try {
            await new Promise<void>((resolve, reject) => {
                let settled = false;
                const stop = (error?: Error): void => {
                    if (settled) return;
                    settled = true;
                    signal.removeEventListener('abort', abort);
                    if (error) reject(error);
                    else resolve();
                };
                const abort = (): void => parser.abort(signal.reason as Error);
                parser.on('error', (error) => stop(error));
                parser.on('ignoredEntry', () => parser.abort(new ConflictException(message)));
                parser.on('entry', (entry: ReadEntry) => {
                    try {
                        signal.throwIfAborted();
                        if (entry.type === 'Directory') return void entry.resume();
                        fileMembers += 1;
                        const name = entry.path;
                        if (
                            fileMembers > 1 ||
                            !name.toLowerCase().endsWith('.gguf') ||
                            name.includes('/') ||
                            name.includes('\\') ||
                            name.startsWith('.')
                        )
                            return void parser.abort(new ConflictException(message));
                        entry.on('error', (error) =>
                            parser.abort(error instanceof Error ? error : new Error(String(error))),
                        );
                        entry.pipe(hashStream).pipe(out);
                    } catch (error) {
                        parser.abort(error instanceof Error ? error : new Error(String(error)));
                    }
                });
                parser.on('end', () => {
                    parserEnded = true;
                    if (!fileMembers) void out.end();
                    if (outFinished) stop();
                });
                out.on('finish', () => {
                    outFinished = true;
                    if (parserEnded) stop();
                });
                out.on('error', (error) => stop(error instanceof Error ? error : new Error(String(error))));
                stream.on('error', (error) => stop(error instanceof Error ? error : new Error(String(error))));
                signal.addEventListener('abort', abort, { once: true });
                signal.throwIfAborted();
                stream.pipe(parser);
            });
            if (fileMembers !== 1) throw new ConflictException(message);
            if (bytes < 1) throw new ConflictException('Архив не содержит GGUF-данных.');
            const handle = await fs.open(target, constants.O_RDWR | constants.O_NOFOLLOW);
            try {
                await handle.chmod(0o400);
                await handle.sync();
            } finally {
                handle.close();
            }
            await check();
            await fs.rename(target, archive);
            const directory = await fs.open(this.root, 'r');
            try {
                await directory.sync();
            } finally {
                directory.close();
            }
            return { sha256: hash.digest('hex'), bytes };
        } finally {
            stream.destroy();
            hashStream.destroy();
            out.destroy();
            await fs.rm(target, { force: true });
        }
    }
}
