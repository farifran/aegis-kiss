/**
 * @license
 * SPDX-License-Identifier: MIT
 */

/**
 * @file contracts/worker.ts
 * @description Contratos tipados para troca de mensagens com sync.worker.
 */

export type WorkerTaskType =
    | 'encrypt'
    | 'encrypt-json'
    | 'decrypt'
    | 'decrypt-with-hash'
    | 'build-ai-prompt'
    | 'build-quote-analysis-prompt'
    | 'prune-habit'
    | 'archive';

export type WorkerTaskMessage =
    | {
        id: string;
        type: 'decrypt' | 'decrypt-with-hash';
        payload: string;
        key?: string;
    }
    | {
        id: string;
        type: Exclude<WorkerTaskType, 'decrypt' | 'decrypt-with-hash'>;
        payload: unknown;
        key?: string;
    };

export type WorkerResponseMessage =
    | { id: string; status: 'success'; result: unknown }
    | { id: string; status: 'error'; error: string };

export type WorkerDecryptWithHashResult = {
    value: unknown;
    hash: string;
};
