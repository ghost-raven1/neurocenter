import { describe, expect, it } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { isCapabilitySlug, KNOWN_CAPABILITIES } from '../model.interfaces';
import { validateModelCreate, validateModelUpdate } from '../model-validation';
import { ggufAcceptance } from '../gguf-import/gguf-import.model';

const baseModel = (capability: unknown) => ({
    name: 'M',
    description: '',
    capability,
    model: 'qwen3:8b',
    runtime: 'ollama',
});

describe('FR-608: open capability slug set (isCapabilitySlug)', () => {
    it('accepts documented + exotic well-formed slugs', () => {
        for (const slug of ['chat', 'embedding', 'vision', 'multimodal', 'rerank', 'audio-transcribe', 'a', 'a-b-c', 'x9-z'])
            expect(isCapabilitySlug(slug)).toBe(true);
    });
    it('accepts a 32-char slug (max length)', () => {
        expect(isCapabilitySlug('a'.repeat(32))).toBe(true);
    });
    it('rejects malformed slugs (I/O#3)', () => {
        // Slug spec [a-z][a-z0-9-]{0,31}: no uppercase, no leading hyphen/digit, no space, ≤32.
        for (const bad of ['Embedding!', '123', '', 'has space', 'HAS-UPPER', '-lead', '-', 'a'.repeat(33)])
            expect(isCapabilitySlug(bad)).toBe(false);
    });
    it('rejects non-strings', () => {
        for (const bad of [123, null, undefined, {}, []]) expect(isCapabilitySlug(bad)).toBe(false);
    });
    it('KNOWN_CAPABILITIES is the documented reference set (non-blocking)', () => {
        expect([...KNOWN_CAPABILITIES].sort()).toEqual(['chat', 'embedding', 'multimodal', 'rerank', 'vision']);
    });
});

describe('FR-608: validateModelCreate open capability (I/O#1/#2/#3)', () => {
    it('accepts a new capability slug (rerank) — open set', () => {
        expect(validateModelCreate(baseModel('rerank')).capability).toBe('rerank');
    });
    it('accepts an exotic slug (audio-transcribe)', () => {
        expect(validateModelCreate(baseModel('audio-transcribe')).capability).toBe('audio-transcribe');
    });
    it('still accepts known slugs (chat/embedding) — regression', () => {
        expect(validateModelCreate(baseModel('chat')).capability).toBe('chat');
        expect(validateModelCreate(baseModel('embedding')).capability).toBe('embedding');
    });
    it('rejects a garbage slug (123 / Embedding!) with BadRequest', () => {
        expect(() => validateModelCreate(baseModel('123'))).toThrow(BadRequestException);
        expect(() => validateModelCreate(baseModel('Embedding!'))).toThrow(BadRequestException);
    });
    it('dimension is still only allowed for embedding (open set preserves the rule)', () => {
        expect(() => validateModelCreate({ ...baseModel('rerank'), dimension: 1024 })).toThrow(BadRequestException);
        expect(() => validateModelCreate({ ...baseModel('chat'), dimension: 1024 })).toThrow(BadRequestException);
        expect(validateModelCreate({ ...baseModel('embedding'), dimension: 1024 }).dimension).toBe(1024);
    });
});

describe('FR-608: ggufAcceptance open capability (I/O#7)', () => {
    const card = (capability: string) => ({ name: 'M', description: '', capability, model: 'qwen3:8b' });
    it('accepts a new capability slug (rerank)', () => {
        expect(ggufAcceptance(card('rerank'), 'abc123').capability).toBe('rerank');
    });
    it('still accepts chat/embedding — regression', () => {
        expect(ggufAcceptance(card('chat'), 'abc123').capability).toBe('chat');
        expect(ggufAcceptance(card('embedding'), 'abc123').capability).toBe('embedding');
    });
    it('rejects a garbage slug', () => {
        expect(() => ggufAcceptance(card('123'), 'abc123')).toThrow(BadRequestException);
    });
    it('rejects unknown keys on the card', () => {
        expect(() => ggufAcceptance({ name: 'M', capability: 'chat', model: 'qwen3:8b', bogus: 1 }, 'abc123')).toThrow(
            BadRequestException,
        );
    });
});

describe('FR-608: validateModelUpdate capability (I/O#9 — смена capability)', () => {
    it('accepts a capability slug change (chat→rerank)', () => {
        expect(validateModelUpdate({ expectedRevision: 1, capability: 'rerank' }).capability).toBe('rerank');
    });
    it('accepts a known capability (embedding)', () => {
        expect(validateModelUpdate({ expectedRevision: 1, capability: 'embedding' }).capability).toBe('embedding');
    });
    it('rejects a garbage capability slug', () => {
        expect(() => validateModelUpdate({ expectedRevision: 1, capability: '123' })).toThrow(BadRequestException);
        expect(() => validateModelUpdate({ expectedRevision: 1, capability: 'Embedding!' })).toThrow(BadRequestException);
    });
    it('omits capability when not supplied (backward compat)', () => {
        expect(validateModelUpdate({ expectedRevision: 1, name: 'M' })).not.toHaveProperty('capability');
    });
});
