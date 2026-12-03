/**
 * @license
 * SPDX-License-Identifier: MIT
 */

/**
 * @file services/workerClient.ts
 * @description Cliente RPC mínimo para o sync.worker (zero-deps).
 */

import { generateUUID, logger } from '../utils';
import { type WorkerTaskType, type WorkerTaskMessage, type WorkerResponseMessage } from '../contracts/worker';

export type { WorkerTaskType, WorkerTaskMessage };

type PendingCallback = {
    resolve: (val: unknown) => void;
    reject: (err: unknown) => void;
    timeoutId: number;
};

let syncWorker: Worker | null = null;
const pending = new Map<string, PendingCallback>();

function rejectAllPending(reason: string) {
    const err = new Error(reason);
    for (const cb of pending.values()) {
        clearTimeout(cb.timeoutId);
        cb.reject(err);
    }
    pending.clear();
}

function resetWorker(reason: string) {
    try {
        if (syncWorker) syncWorker.terminate();
    } catch (e) {
        logger.warn('[Worker] Failed to terminate worker cleanly.', e);
    }
    syncWorker = null;
    rejectAllPending(reason);
}

function ensureWorker(workerUrl: string): Worker {
    if (syncWorker) return syncWorker;

    syncWorker = new Worker(workerUrl, { type: 'module' });

    syncWorker.onmessage = (e: MessageEvent) => {
        const raw: unknown = e.data;
        if (!raw || typeof raw !== 'object') return;
        const data = raw as Partial<WorkerResponseMessage> & { id?: unknown; status?: unknown; result?: unknown; error?: unknown };
        const id = typeof data.id === 'string' ? data.id : null;
        if (!id) return;

        const cb = pending.get(id);
        if (!cb) return;

        pending.delete(id);
        clearTimeout(cb.timeoutId);

        if (data.status === 'success') cb.resolve(data.result);
        else cb.reject(new Error(typeof data.error === 'string' && data.error ? data.error : 'Worker error'));
    };

    syncWorker.onerror = (e) => {
        logger.error('Critical Worker Error:', e);
        resetWorker('Worker crashed');
    };

    return syncWorker;
}

export function runWorkerTask<T>(
    type: WorkerTaskType,
    payload: unknown,
    options: { key?: string; timeoutMs: number; workerUrl?: string } = { timeoutMs: 0 }
): Promise<T> {
    const workerUrl = options.workerUrl || './sync-worker.js';
    const timeoutMs = options.timeoutMs;

    return new Promise<T>((resolve, reject) => {
        const id = generateUUID();
        const timeoutId = window.setTimeout(() => {
            if (!pending.has(id)) return;
            resetWorker('Worker timeout');
        }, timeoutMs);

        pending.set(id, { resolve: (val) => resolve(val as T), reject, timeoutId });

        try {
            const worker = ensureWorker(workerUrl);
            const msg: WorkerTaskMessage = (type === 'decrypt' || type === 'decrypt-with-hash')
                ? { id, type, payload: typeof payload === 'string' ? payload : String(payload ?? ''), key: options.key }
                : { id, type, payload, key: options.key };
            worker.postMessage(msg);
        } catch (err) {
            clearTimeout(timeoutId);
            pending.delete(id);
            reject(err);
        }
    });
}
