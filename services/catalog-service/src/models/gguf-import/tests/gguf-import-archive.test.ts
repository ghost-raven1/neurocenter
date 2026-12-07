import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import * as tar from 'tar';
import { afterEach, describe, expect, it } from 'vitest';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { GgufImportFiles } from '../gguf-import.files';
import { ggufIntent } from '../gguf-import.model';
import type { IGgufImportPolicy } from '../../../../../shared/gguf-import-policy.cjs';
import { DEFAULT_GGUF_IMPORT_POLICY } from '../../../../../shared/gguf-import-policy.cjs';

const ID = '0e5f8b2c-9a7d-4c1e-8f3a-2b6d4e8c1f02';
const REQUEST_KEY = '1d8fbf80-4dd6-49ac-ae54-c64ff7770990';
const GGUF_BYTES = Buffer.from('GGUF-TEST-CONTENT-'.repeat(1024));
const GGUF_SHA = createHash('sha256').update(GGUF_BYTES).digest('hex');

const noCheck = async (): Promise<void> => {};

let tmp: string;
const cleanup = async (): Promise<void> => {
    if (tmp) await fs.rm(tmp, { recursive: true, force: true });
    tmp = '';
};
afterEach(async () => {
    await cleanup();
});

/** Собирает .tar.gz в tmp/archive.tar.gz из заданных членов (относительно staging-dir). */
async function makeArchive(files: Array<{ name: string; content?: Buffer | string; link?: boolean }>): Promise<string> {
    const staging = path.join(tmp, 'staging');
    await fs.mkdir(staging, { recursive: true });
    for (const file of files) {
        const target = path.join(staging, file.name);
        if (file.link) {
            await fs.symlink('model.gguf', target);
        } else if (file.name.endsWith('/')) {
            await fs.mkdir(target, { recursive: true });
        } else {
            await fs.mkdir(path.dirname(target), { recursive: true });
            await fs.writeFile(target, file.content ?? '');
        }
    }
    const out = path.join(tmp, 'archive.tar.gz');
    const names = files.map((file) => file.name);
    await tar.c({ cwd: staging, gzip: true, file: out }, names);
    return out;
}

/** Архив копируется в хранилище как filename(id) (chmod 400) — как после receiveGguf. */
async function stageArchive(files: Array<{ name: string; content: Buffer | string; link?: boolean }>, corrupt = false) {
    tmp = path.join(os.tmpdir(), `gguf-archive-test-${Math.random().toString(36).slice(2)}`);
    await fs.mkdir(tmp, { recursive: true });
    const storage = path.join(tmp, 'storage');
    await fs.mkdir(storage);
    const filesImpl = new GgufImportFiles(storage);
    const archive = await makeArchive(files);
    if (corrupt) {
        const bytes = await fs.readFile(archive);
        await fs.writeFile(archive, bytes.subarray(0, Math.floor(bytes.length / 2)));
    }
    await fs.copyFile(archive, filesImpl.filename(ID));
    await fs.chmod(filesImpl.filename(ID), 0o400);
    return filesImpl;
}

describe('FR-601 E1: ggufIntent — .gguf или .tar.gz', () => {
    const limits: IGgufImportPolicy = {
        ...DEFAULT_GGUF_IMPORT_POLICY,
        maximumBytes: 1024 * 1024 * 1024,
        maximumArchiveBytes: 8 * 1024 * 1024 * 1024,
    };

    it('прямой .gguf в пределах maximumBytes — принят', () => {
        const intent = ggufIntent({ requestKey: REQUEST_KEY, fileName: 'model.gguf', bytes: 512 }, limits);
        expect(intent.fileName).toBe('model.gguf');
        expect(intent.bytes).toBe(512);
    });

    it('.tar.gz в пределах maximumArchiveBytes — принят', () => {
        const intent = ggufIntent({ requestKey: REQUEST_KEY, fileName: 'model.tar.gz', bytes: 1024 * 1024 }, limits);
        expect(intent.fileName).toBe('model.tar.gz');
    });

    it('.tar.gz выше maximumArchiveBytes — 400 (interim nginx-ceiling)', () => {
        expect(() =>
            ggufIntent({ requestKey: REQUEST_KEY, fileName: 'model.tar.gz', bytes: 8 * 1024 ** 3 + 1 }, limits),
        ).toThrow(BadRequestException);
    });

    it('.gguf выше maximumBytes — 400, даже если ниже maximumArchiveBytes (лимиты по типу)', () => {
        const tight: IGgufImportPolicy = { ...limits, maximumBytes: 100 };
        expect(() => ggufIntent({ requestKey: REQUEST_KEY, fileName: 'model.gguf', bytes: 101 }, tight)).toThrow(
            BadRequestException,
        );
    });

    it('.gz (не .tar.gz) — отклонён', () => {
        expect(() => ggufIntent({ requestKey: REQUEST_KEY, fileName: 'model.gz', bytes: 512 }, limits)).toThrow(
            BadRequestException,
        );
    });

    it('регистр расширения не важен (.GGUF / .TAR.GZ)', () => {
        expect(ggufIntent({ requestKey: REQUEST_KEY, fileName: 'MODEL.GGUF', bytes: 1 }, limits).fileName).toBe(
            'MODEL.GGUF',
        );
        expect(ggufIntent({ requestKey: REQUEST_KEY, fileName: 'MODEL.TAR.GZ', bytes: 1 }, limits).fileName).toBe(
            'MODEL.TAR.GZ',
        );
    });
});

describe('FR-601 E1: extractGgufFromArchive — строго один GGUF в архиве', () => {
    it('валидный архив: извлечён GGUF, SHA/байты, архив заменён файлом на диске', async () => {
        const filesImpl = await stageArchive([{ name: 'model.gguf', content: GGUF_BYTES }]);
        try {
            const result = await filesImpl.extractGgufFromArchive(
                ID,
                1024 * 1024,
                new AbortController().signal,
                noCheck,
                1000,
            );
            expect(result.sha256).toBe(GGUF_SHA);
            expect(result.bytes).toBe(GGUF_BYTES.length);
            const onDisk = await fs.readFile(filesImpl.filename(ID));
            expect(onDisk.equals(GGUF_BYTES)).toBe(true);
            const stat = await fs.stat(filesImpl.filename(ID));
            expect(stat.mode & 0o222).toBe(0);
            // partial-файл зачищен
            const leftovers = (await fs.readdir(filesImpl.root)).filter((name) => name.includes('gguf-extract'));
            expect(leftovers).toHaveLength(0);
        } finally {
            await cleanup();
        }
    });

    it('два GGUF в архиве — отклонён (OQ-2)', async () => {
        const filesImpl = await stageArchive([
            { name: 'model-a.gguf', content: GGUF_BYTES },
            { name: 'model-b.gguf', content: GGUF_BYTES },
        ]);
        await expect(
            filesImpl.extractGgufFromArchive(ID, 1024 * 1024, new AbortController().signal, noCheck, 1000),
        ).rejects.toThrow(ConflictException);
        await cleanup();
    });

    it('чужой (не .gguf) файл в архиве — отклонён', async () => {
        const filesImpl = await stageArchive([{ name: 'readme.txt', content: 'hello' }]);
        await expect(
            filesImpl.extractGgufFromArchive(ID, 1024 * 1024, new AbortController().signal, noCheck, 1000),
        ).rejects.toThrow(ConflictException);
        await cleanup();
    });

    it('вложенный путь (subdir/model.gguf) — отклонён', async () => {
        const filesImpl = await stageArchive([{ name: 'subdir/model.gguf', content: GGUF_BYTES }]);
        await expect(
            filesImpl.extractGgufFromArchive(ID, 1024 * 1024, new AbortController().signal, noCheck, 1000),
        ).rejects.toThrow(ConflictException);
        await cleanup();
    });

    it('символическая ссылка в архиве — отклонён (служебные записи запрещены)', async () => {
        const filesImpl = await stageArchive([{ name: 'link.gguf', content: GGUF_BYTES, link: true }]);
        await expect(
            filesImpl.extractGgufFromArchive(ID, 1024 * 1024, new AbortController().signal, noCheck, 1000),
        ).rejects.toThrow(ConflictException);
        await cleanup();
    });

    it('пустой архив (без членов) — отклонён', async () => {
        const filesImpl = await stageArchive([{ name: 'only-dir/', content: '' }]);
        await expect(
            filesImpl.extractGgufFromArchive(ID, 1024 * 1024, new AbortController().signal, noCheck, 1000),
        ).rejects.toThrow(ConflictException);
        await cleanup();
    });

    it('извлечённый GGUF выше maximumBytes — отклонён (продукт-лимит GGUF)', async () => {
        const big = Buffer.alloc(2048, 1);
        const filesImpl = await stageArchive([{ name: 'big.gguf', content: big }]);
        await expect(
            filesImpl.extractGgufFromArchive(ID, 1024, new AbortController().signal, noCheck, 1000),
        ).rejects.toThrow(/превышает настроенный размер/);
        await cleanup();
    });

    it('повреждённый (обрванный) архив — отклонён', async () => {
        const filesImpl = await stageArchive([{ name: 'model.gguf', content: GGUF_BYTES }], true);
        await expect(
            filesImpl.extractGgufFromArchive(ID, 1024 * 1024, new AbortController().signal, noCheck, 1000),
        ).rejects.toThrow();
        await cleanup();
    });

    it('abort-сигнал — распаковка прервана, partial зачищен', async () => {
        const big = Buffer.alloc(4 * 1024 * 1024, 1);
        const filesImpl = await stageArchive([{ name: 'model.gguf', content: big }]);
        const controller = new AbortController();
        const promise = filesImpl.extractGgufFromArchive(ID, 1024 * 1024 * 1024, controller.signal, noCheck, 1);
        controller.abort(new Error('test-abort'));
        await expect(promise).rejects.toThrow();
        const leftovers = (await fs.readdir(filesImpl.root)).filter((name) => name.includes('gguf-extract'));
        expect(leftovers).toHaveLength(0);
        await cleanup();
    });
});
