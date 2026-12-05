/**
 * @file services/sync.worker.test.ts
 * @description Testes para criptografia/descriptografia do Web Worker (sync.worker.ts).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { murmurHash3 } from './murmurHash3';
import type { WorkerTaskMessage, WorkerResponseMessage } from '../contracts/worker';

describe('⚙️ Sync Web Worker (sync.worker.ts)', () => {
    let postedMessages: WorkerResponseMessage[];
    let originalPostMessage: typeof self.postMessage;

    beforeEach(async () => {
        vi.resetModules();
        postedMessages = [];
        originalPostMessage = self.postMessage;
        self.postMessage = ((message: WorkerResponseMessage) => {
            postedMessages.push(message);
        }) as typeof self.postMessage;
        await import('./sync.worker');
    });

    afterEach(() => {
        self.postMessage = originalPostMessage;
        self.onmessage = null;
        vi.restoreAllMocks();
    });

    async function dispatchTask(msg: WorkerTaskMessage): Promise<WorkerResponseMessage> {
        const handler = self.onmessage;
        if (!handler) throw new Error('Worker onmessage handler not registered');
        const before = postedMessages.length;
        await handler.call(self, { data: msg } as MessageEvent<WorkerTaskMessage>);
        const reply = postedMessages[before];
        if (!reply) throw new Error('Worker did not post a response');
        return reply;
    }

    it('AC-3: encrypt-json e decrypt-with-hash suportam shard > 256 KB sem Stack Overflow e com extractable=false', async () => {
        const deriveKeySpy = vi.spyOn(crypto.subtle, 'deriveKey');
        const syncKey = '12345678-1234-4123-8123-123456789abc';
        const largeShardObj = {
            version: 10,
            habits: [{ id: 'h-1', note: 'x'.repeat(300_000) }]
        };
        const largeJson = JSON.stringify(largeShardObj);

        const encReply = await dispatchTask({
            id: 'req-enc-json',
            type: 'encrypt-json',
            payload: largeJson,
            key: syncKey
        });

        expect(encReply.status).toBe('success');
        expect(typeof encReply.result).toBe('string');
        const ciphertext = encReply.result as string;
        expect(ciphertext).toMatch(/^[A-Za-z0-9+/]+=*$/);

        const decReply = await dispatchTask({
            id: 'req-dec-hash',
            type: 'decrypt-with-hash',
            payload: ciphertext,
            key: syncKey
        });

        expect(decReply.status).toBe('success');
        const result = decReply.result as { value: unknown; hash: string };
        expect(result.value).toEqual(largeShardObj);
        expect(result.hash).toBe(murmurHash3(largeJson));

        expect(deriveKeySpy).toHaveBeenCalledTimes(2);
        for (const call of deriveKeySpy.mock.calls) {
            expect(call[3]).toBe(false);
        }
        const derivedKey = await deriveKeySpy.mock.results[0].value;
        expect(derivedKey.extractable).toBe(false);
        await expect(crypto.subtle.exportKey('raw', derivedKey)).rejects.toThrow();
    });

    it('AC-3: encrypt e decrypt preservam BigInt e Map via replacer/reviver', async () => {
        const syncKey = 'abcdef01-2345-4678-89ab-cdef01234567';
        const payload = {
            count: 9007199254740993n,
            logs: new Map<string, bigint>([['h1_2026-01', 0x1ffn]])
        };

        const encReply = await dispatchTask({
            id: 'req-enc-obj',
            type: 'encrypt',
            payload,
            key: syncKey
        });
        expect(encReply.status).toBe('success');

        const decReply = await dispatchTask({
            id: 'req-dec-obj',
            type: 'decrypt',
            payload: encReply.result as string,
            key: syncKey
        });
        expect(decReply.status).toBe('success');

        const recovered = decReply.result as { count: bigint; logs: Map<string, bigint> };
        expect(recovered.count).toBe(9007199254740993n);
        expect(recovered.logs).toBeInstanceOf(Map);
        expect(recovered.logs.get('h1_2026-01')).toBe(0x1ffn);
    });

    it('AC-3: retorna status error para ciphertext malformado ou chave incorreta', async () => {
        const badReply = await dispatchTask({
            id: 'req-bad-b64',
            type: 'decrypt',
            payload: '!!!base64-invalido!!!',
            key: '12345678-1234-4123-8123-123456789abc'
        });

        expect(badReply.status).toBe('error');
        expect(typeof badReply.error).toBe('string');
        expect(badReply.error?.length).toBeGreaterThan(0);

        const encReply = await dispatchTask({
            id: 'req-enc-valid',
            type: 'encrypt-json',
            payload: '{"ok":true}',
            key: 'key-correta-1234'
        });
        expect(encReply.status).toBe('success');

        const wrongKeyReply = await dispatchTask({
            id: 'req-wrong-key',
            type: 'decrypt-with-hash',
            payload: encReply.result as string,
            key: 'key-errada-5678'
        });

        expect(wrongKeyReply.status).toBe('error');
        expect(typeof wrongKeyReply.error).toBe('string');
        expect(wrongKeyReply.error?.length).toBeGreaterThan(0);
    });
});
