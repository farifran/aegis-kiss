/**
 * @file tests/strictTypes.test.ts
 * @description Provas falsificáveis (AC-5 e AC-6) para render/ui.ts, listeners.ts, index.tsx e zero `any` em produção.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

describe('AC-5 e AC-6: Infraestrutura tipada e zero `any` em produção', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
        vi.restoreAllMocks();
    });

    afterEach(() => {
        vi.resetModules();
    });

    it('AC-5 (render/ui.ts): defineLazy cacheia elemento encontrado, retorna null para opcional e lança erro se obrigatório ausente', async () => {
        const appContainer = document.createElement('div');
        appContainer.className = 'app-container';
        document.body.appendChild(appContainer);

        vi.resetModules();
        const { ui } = await import('../render/ui');

        const first = ui.appContainer;
        const second = ui.appContainer;
        expect(first).toBe(appContainer);
        expect(second).toBe(first);

        // Elemento opcional inexistente retorna null sem lançar
        expect(ui.habitConscienceDisplay).toBeNull();

        // Elemento obrigatório inexistente lança erro explícito
        expect(() => ui.calendarStrip).toThrow('UI element "#calendar-strip" not found.');
    });

    it('AC-5 (listeners.ts): setupEventListeners usa window.scheduler.postTask e Notification tipado no primeiro gesto', async () => {
        vi.resetModules();

        const postTask = vi.fn((cb: () => void) => {
            cb();
            return Promise.resolve();
        });
        const origScheduler = window.scheduler;
        const origNotification = globalThis.Notification;
        const requestPermission = vi.fn().mockResolvedValue('denied');

        window.scheduler = { postTask };
        Object.defineProperty(globalThis, 'Notification', {
            value: { permission: 'default', requestPermission },
            configurable: true,
            writable: true,
        });

        const setLocalPushOptIn = vi.fn();
        vi.doMock('../render/ui', () => ({
            ui: { habitContainer: document.createElement('div') },
        }));
        vi.doMock('../render', () => ({
            renderApp: vi.fn(),
            renderAINotificationState: vi.fn(),
            updateNotificationUI: vi.fn(),
            initModalEngine: vi.fn(),
            getCachedHabitCard: vi.fn(),
            updateHabitCardElement: vi.fn(),
            updateDayVisuals: vi.fn(),
        }));
        vi.doMock('../listeners/modals', () => ({ setupModalListeners: vi.fn() }));
        vi.doMock('../listeners/cards', () => ({ setupCardListeners: vi.fn() }));
        vi.doMock('../listeners/drag', () => ({ setupDragHandler: vi.fn() }));
        vi.doMock('../listeners/swipe', () => ({ setupSwipeHandler: vi.fn() }));
        vi.doMock('../listeners/calendar', () => ({ setupCalendarListeners: vi.fn() }));
        vi.doMock('../listeners/chart', () => ({ setupChartListeners: vi.fn() }));
        vi.doMock('../services/cloud', () => ({
            pullRemoteChanges: vi.fn(async () => {}),
            syncStateWithCloud: vi.fn(),
        }));
        vi.doMock('../services/analysis', () => ({ checkAndAnalyzeDayContext: vi.fn() }));
        vi.doMock('../utils', async (importOriginal) => {
            const actual = await importOriginal<typeof import('../utils')>();
            return {
                ...actual,
                getLocalPushOptIn: vi.fn(() => null),
                setLocalPushOptIn,
                hasRequestedPushPermission: vi.fn(() => false),
                getPushPermissionRequestAgeMs: vi.fn(() => null),
                markPushPermissionRequested: vi.fn(),
                ensureOneSignalReady: vi.fn(),
            };
        });

        try {
            const { setupEventListeners } = await import('../listeners');
            setupEventListeners();

            expect(postTask).toHaveBeenCalledWith(expect.any(Function), { priority: 'user-visible' });

            window.dispatchEvent(new Event('pointerdown'));
            await new Promise((resolve) => setTimeout(resolve, 0));

            expect(requestPermission).toHaveBeenCalledTimes(1);
            expect(setLocalPushOptIn).toHaveBeenCalledWith(false);
        } finally {
            window.scheduler = origScheduler;
            Object.defineProperty(globalThis, 'Notification', {
                value: origNotification,
                configurable: true,
                writable: true,
            });
            vi.doUnmock('../render/ui');
            vi.doUnmock('../render');
            vi.doUnmock('../listeners/modals');
            vi.doUnmock('../listeners/cards');
            vi.doUnmock('../listeners/drag');
            vi.doUnmock('../listeners/swipe');
            vi.doUnmock('../listeners/calendar');
            vi.doUnmock('../listeners/chart');
            vi.doUnmock('../services/cloud');
            vi.doUnmock('../services/analysis');
            vi.doUnmock('../utils');
        }
    });

    it('AC-5 (index.tsx): bootstrap limpa window.bootWatchdog sem delete e agenda tarefas via window.scheduler.postTask', async () => {
        vi.resetModules();
        sessionStorage.clear();

        const postTask = vi.fn((cb: () => void) => {
            cb();
            return Promise.resolve();
        });
        const origScheduler = window.scheduler;
        const origBootWatchdog = window.bootWatchdog;
        const origNotification = globalThis.Notification;
        const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');

        const watchdogHandle = setTimeout(() => {}, 60_000);
        window.bootWatchdog = watchdogHandle;
        window.scheduler = { postTask };
        Object.defineProperty(globalThis, 'Notification', {
            value: { permission: 'default' },
            configurable: true,
            writable: true,
        });

        const performArchivalCheck = vi.fn();

        vi.doMock('../services/persistence', () => ({
            loadState: vi.fn(async () => null),
            registerSyncHandler: vi.fn(),
            saveState: vi.fn(async () => {}),
        }));
        vi.doMock('../render', () => ({
            renderApp: vi.fn(),
            initI18n: vi.fn(async () => {}),
            updateUIText: vi.fn(async () => {}),
            showConfirmationModal: vi.fn(),
        }));
        vi.doMock('../listeners', () => ({ setupEventListeners: vi.fn() }));
        vi.doMock('../services/habitActions', () => ({
            handleDayTransition: vi.fn(),
            performArchivalCheck,
        }));
        vi.doMock('../listeners/sync', () => ({ initSync: vi.fn() }));
        vi.doMock('../services/cloud', () => ({
            fetchStateFromCloud: vi.fn(async () => undefined),
            syncStateWithCloud: vi.fn(),
            setSyncStatus: vi.fn(),
        }));
        vi.doMock('../services/api', () => ({
            hasLocalSyncKey: vi.fn(() => false),
            initAuth: vi.fn(async () => {}),
        }));
        vi.doMock('../services/badge', () => ({ updateAppBadge: vi.fn() }));
        vi.doMock('../utils', async (importOriginal) => {
            const actual = await importOriginal<typeof import('../utils')>();
            return {
                ...actual,
                setupMidnightLoop: vi.fn(),
                getLocalPushOptIn: vi.fn(() => false),
                ensureOneSignalReady: vi.fn(async () => ({})),
            };
        });

        try {
            await import('../index');
            await new Promise((resolve) => setTimeout(resolve, 20));

            expect(clearTimeoutSpy).toHaveBeenCalledWith(watchdogHandle);
            expect(window.bootWatchdog).toBeUndefined();
            expect(postTask).toHaveBeenCalledWith(expect.any(Function), { priority: 'background' });
            expect(performArchivalCheck).toHaveBeenCalledTimes(1);
        } finally {
            clearTimeout(watchdogHandle);
            window.scheduler = origScheduler;
            window.bootWatchdog = origBootWatchdog;
            Object.defineProperty(globalThis, 'Notification', {
                value: origNotification,
                configurable: true,
                writable: true,
            });
            vi.doUnmock('../services/persistence');
            vi.doUnmock('../render');
            vi.doUnmock('../listeners');
            vi.doUnmock('../services/habitActions');
            vi.doUnmock('../listeners/sync');
            vi.doUnmock('../services/cloud');
            vi.doUnmock('../services/api');
            vi.doUnmock('../services/badge');
            vi.doUnmock('../utils');
        }
    });

    it('AC-6: garante 0 ocorrências explícitas de `any` na AST de todos os arquivos de produção de src/askesis/', () => {
        const rootDir = process.cwd();
        const ignoredDirs = new Set(['node_modules', 'dist', '.git', 'tests', 'coverage']);
        const ignoredFiles = new Set(['vitest.config.ts', 'vitest.setup.ts']);

        const productionFiles: string[] = [];
        const walk = (dir: string) => {
            for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
                if (ignoredDirs.has(ent.name)) continue;
                const fullPath = path.join(dir, ent.name);
                if (ent.isDirectory()) {
                    walk(fullPath);
                } else if (
                    /\.(ts|tsx|d\.ts|mts|cts)$/.test(ent.name)
                    && !ent.name.endsWith('.test.ts')
                    && !ignoredFiles.has(ent.name)
                ) {
                    productionFiles.push(fullPath);
                }
            }
        };
        walk(rootDir);

        expect(productionFiles.length).toBeGreaterThan(20);

        const anyLocations: string[] = [];
        for (const file of productionFiles) {
            const source = fs.readFileSync(file, 'utf8');
            const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
            const visit = (node: ts.Node) => {
                if (node.kind === ts.SyntaxKind.AnyKeyword) {
                    const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
                    anyLocations.push(`${path.relative(rootDir, file)}:${pos.line + 1}`);
                }
                ts.forEachChild(node, visit);
            };
            visit(sf);
        }

        expect(anyLocations).toEqual([]);
    });
});
