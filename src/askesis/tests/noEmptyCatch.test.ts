/**
 * @file tests/noEmptyCatch.test.ts
 * @description Provas falsificáveis (AC-1..AC-6) garantindo diagnóstico explícito em todos os fluxos de erro e invariante AST de zero `catch` vazios.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { APP_VERSION, type AppState } from '../state';
import { clearTestState } from './test-utils';

const UUID_V4_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function flushAsync(ms = 20): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('Eliminação de catch vazios (AC-1..AC-6)', () => {
    beforeEach(() => {
        clearTestState();
        document.body.replaceChildren();
        vi.restoreAllMocks();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.resetModules();
    });

    it('AC-1 (utils.ts): registra logger.warn em todos os 7 fallbacks best-effort sem propagar exceções', async () => {
        vi.resetModules();
        const utils = await import('../utils');
        const warnSpy = vi.spyOn(utils.logger, 'warn').mockImplementation(() => {});

        // 1. generateUUID: crypto.randomUUID falha -> fallback gera UUID v4 válido e loga aviso
        const randomUuidSpy = vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(() => {
            throw new Error('randomUUID unavailable');
        });
        try {
            const uuid = utils.generateUUID();
            expect(uuid).toMatch(UUID_V4_REGEX);
            expect(warnSpy).toHaveBeenCalledWith(
                '[Utils] crypto.randomUUID failed, falling back to getRandomValues.',
                expect.any(Error)
            );
        } finally {
            randomUuidSpy.mockRestore();
        }

        // 2 & 3. setLocalPushOptIn & markPushPermissionRequested: localStorage.setItem falha
        const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new Error('QuotaExceededError');
        });
        try {
            expect(() => utils.setLocalPushOptIn(true)).not.toThrow();
            expect(warnSpy).toHaveBeenCalledWith(
                '[Push] Failed to persist push opt-in state.',
                expect.any(Error)
            );

            expect(() => utils.markPushPermissionRequested()).not.toThrow();
            expect(warnSpy).toHaveBeenCalledWith(
                '[Push] Failed to persist push permission request timestamp.',
                expect.any(Error)
            );
        } finally {
            setItemSpy.mockRestore();
        }

        // 4. clearPushPermissionState: localStorage.removeItem falha
        const removeItemSpy = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
            throw new Error('StorageBlocked');
        });
        try {
            expect(() => utils.clearPushPermissionState()).not.toThrow();
            expect(warnSpy).toHaveBeenCalledWith(
                '[Push] Failed to clear push permission state.',
                expect.any(Error)
            );
        } finally {
            removeItemSpy.mockRestore();
        }

        // 5. enableOneSignalInServiceWorker: navigator.serviceWorker.register rejeita
        const origSwDesc = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
        Object.defineProperty(navigator, 'serviceWorker', {
            value: { register: vi.fn().mockRejectedValue(new Error('SW register failed')) },
            configurable: true,
        });
        try {
            await expect(utils.enableOneSignalInServiceWorker()).resolves.toBeUndefined();
            expect(warnSpy).toHaveBeenCalledWith(
                '[Push] Failed to register push service worker.',
                expect.any(Error)
            );
        } finally {
            if (origSwDesc) Object.defineProperty(navigator, 'serviceWorker', origSwDesc);
            else Reflect.deleteProperty(navigator, 'serviceWorker');
        }

        // 6. triggerHaptic: navigator.vibrate lança erro
        const origVibrateDesc = Object.getOwnPropertyDescriptor(navigator, 'vibrate');
        Object.defineProperty(navigator, 'vibrate', {
            value: vi.fn(() => {
                throw new Error('Vibration blocked');
            }),
            configurable: true,
        });
        try {
            expect(() => utils.triggerHaptic('selection')).not.toThrow();
            expect(warnSpy).toHaveBeenCalledWith(
                '[Haptics] Vibration blocked or unsupported.',
                expect.any(Error)
            );
        } finally {
            if (origVibrateDesc) Object.defineProperty(navigator, 'vibrate', origVibrateDesc);
            else Reflect.deleteProperty(navigator, 'vibrate');
        }

        // 7. ensureOneSignalReady: getter de optedIn lança erro após init
        const oneSignalWindow = window as unknown as {
            OneSignal?: unknown;
            OneSignalDeferred?: Array<(sdk: unknown) => void>;
        };
        const origOneSignal = oneSignalWindow.OneSignal;
        const origDeferred = oneSignalWindow.OneSignalDeferred;
        delete oneSignalWindow.OneSignal;
        delete oneSignalWindow.OneSignalDeferred;

        const fakeOneSignal = {
            init: vi.fn().mockResolvedValue(undefined),
            Notifications: {
                addEventListener: vi.fn(),
                requestPermission: vi.fn().mockResolvedValue(undefined),
            },
            User: {
                PushSubscription: {
                    optOut: vi.fn().mockResolvedValue(undefined),
                    get optedIn(): boolean {
                        throw new Error('optedIn getter failed');
                    },
                },
            },
        };

        const appendSpy = vi.spyOn(document.head, 'appendChild').mockImplementation((node: Node) => {
            queueMicrotask(() => {
                node.dispatchEvent(new Event('load'));
                const deferred = oneSignalWindow.OneSignalDeferred;
                if (deferred) {
                    for (const cb of deferred) cb(fakeOneSignal);
                }
            });
            return node;
        });

        try {
            const sdk = await utils.ensureOneSignalReady();
            expect(sdk).toBe(fakeOneSignal);
            expect(warnSpy).toHaveBeenCalledWith(
                '[Push] Failed to sync OneSignal opt-in state.',
                expect.any(Error)
            );
        } finally {
            appendSpy.mockRestore();
            oneSignalWindow.OneSignal = origOneSignal;
            oneSignalWindow.OneSignalDeferred = origDeferred;
        }
    });

    it('AC-2 (listeners.ts): emite logger.warn nas falhas de push e logger.error em setupHeavyInteractions', async () => {
        const origScheduler = window.scheduler;
        const origNotification = globalThis.Notification;
        const origSwDesc = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');

        const runListenersScenario = async (opts: {
            requestPermissionImpl: () => Promise<NotificationPermission>;
            ensureOneSignalReadyImpl: () => Promise<unknown>;
            swRegisterImpl?: () => Promise<unknown>;
            dragSetupImpl?: () => void;
        }) => {
            vi.resetModules();
            const warnSpy = vi.fn();
            const errorSpy = vi.fn();

            window.scheduler = {
                postTask: (cb: () => void) => {
                    cb();
                    return Promise.resolve();
                },
            };
            Object.defineProperty(globalThis, 'Notification', {
                value: { permission: 'default', requestPermission: vi.fn(opts.requestPermissionImpl) },
                configurable: true,
                writable: true,
            });
            Object.defineProperty(navigator, 'serviceWorker', {
                value: {
                    register: vi.fn(opts.swRegisterImpl ?? (() => Promise.resolve())),
                    addEventListener: vi.fn(),
                },
                configurable: true,
            });

            vi.doMock('../render/ui', () => ({ ui: { habitContainer: document.createElement('div') } }));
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
            vi.doMock('../listeners/drag', () => ({ setupDragHandler: vi.fn(opts.dragSetupImpl ?? (() => {})) }));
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
                    logger: { info: vi.fn(), warn: warnSpy, error: errorSpy },
                    getLocalPushOptIn: vi.fn(() => null),
                    setLocalPushOptIn: vi.fn(),
                    hasRequestedPushPermission: vi.fn(() => false),
                    getPushPermissionRequestAgeMs: vi.fn(() => null),
                    markPushPermissionRequested: vi.fn(),
                    ensureOneSignalReady: vi.fn(opts.ensureOneSignalReadyImpl),
                };
            });

            try {
                const { setupEventListeners } = await import('../listeners');
                setupEventListeners();
                window.dispatchEvent(new Event('pointerdown'));
                await flushAsync();
                return { warnSpy, errorSpy };
            } finally {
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
        };

        try {
            // Cenário A: permissão concedida, SW register rejeita e OneSignal.Notifications.requestPermission rejeita
            const resA = await runListenersScenario({
                requestPermissionImpl: async () => 'granted',
                swRegisterImpl: () => Promise.reject(new Error('SW push failed')),
                ensureOneSignalReadyImpl: async () => ({
                    Notifications: {
                        requestPermission: vi.fn().mockRejectedValue(new Error('OS perm failed')),
                    },
                }),
            });
            expect(resA.warnSpy).toHaveBeenCalledWith(
                '[Push] Failed to register push service worker.',
                expect.any(Error)
            );
            expect(resA.warnSpy).toHaveBeenCalledWith(
                '[Push] OneSignal requestPermission failed.',
                expect.any(Error)
            );

            // Cenário B: ensureOneSignalReady rejeita após permissão concedida
            const resB = await runListenersScenario({
                requestPermissionImpl: async () => 'granted',
                ensureOneSignalReadyImpl: () => Promise.reject(new Error('OS init failed')),
            });
            expect(resB.warnSpy).toHaveBeenCalledWith(
                '[Push] Failed to initialize OneSignal after permission grant.',
                expect.any(Error)
            );

            // Cenário C: Notification.requestPermission rejeita e setupHeavyInteractions lança erro síncrono
            const resC = await runListenersScenario({
                requestPermissionImpl: () => Promise.reject(new Error('Notification API broken')),
                ensureOneSignalReadyImpl: async () => ({}),
                dragSetupImpl: () => {
                    throw new Error('Drag init crash');
                },
            });
            expect(resC.warnSpy).toHaveBeenCalledWith(
                '[Push] Automatic push permission request failed.',
                expect.any(Error)
            );
            expect(resC.errorSpy).toHaveBeenCalledWith(
                '[Listeners] Failed to initialize heavy interactions.',
                expect.any(Error)
            );
        } finally {
            window.scheduler = origScheduler;
            Object.defineProperty(globalThis, 'Notification', {
                value: origNotification,
                configurable: true,
                writable: true,
            });
            if (origSwDesc) Object.defineProperty(navigator, 'serviceWorker', origSwDesc);
            else Reflect.deleteProperty(navigator, 'serviceWorker');
        }
    });

    it('AC-2 (listeners/modals.ts): registra logger.warn em falhas do toggle de notificações preservando a UI', async () => {
        vi.resetModules();
        const warnSpy = vi.fn();
        const setLocalPushOptIn = vi.fn();
        const updateNotificationUI = vi.fn();
        const swRegister = vi.fn().mockRejectedValue(new Error('SW register failed'));
        const origNotification = globalThis.Notification;
        const origSwDesc = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');

        const toggle = document.createElement('input');
        toggle.type = 'checkbox';
        const statusDesc = document.createElement('p');
        const editHabitForm = document.createElement('form');
        const habitNameInput = document.createElement('input');
        habitNameInput.name = 'habit-name';
        editHabitForm.appendChild(habitNameInput);
        const cachedElements = new Map<string | symbol, HTMLElement>([
            ['notificationToggle', toggle],
            ['notificationStatusDesc', statusDesc],
            ['editHabitForm', editHabitForm],
        ]);
        const uiProxy = new Proxy<Record<string | symbol, HTMLElement>>({}, {
            get(_target, prop) {
                if (!cachedElements.has(prop)) {
                    const key = String(prop);
                    const tag = key.endsWith('Form')
                        ? 'form'
                        : key.endsWith('Input')
                            ? 'input'
                            : key.endsWith('Textarea')
                                ? 'textarea'
                                : key.endsWith('Btn')
                                    ? 'button'
                                    : 'div';
                    cachedElements.set(prop, document.createElement(tag));
                }
                return cachedElements.get(prop)!;
            },
        });

        let nextOneSignal: unknown;
        const ensureOneSignalReady = vi.fn(async () => nextOneSignal);

        Object.defineProperty(globalThis, 'Notification', {
            value: { permission: 'granted', requestPermission: vi.fn().mockResolvedValue('granted') },
            configurable: true,
            writable: true,
        });
        Object.defineProperty(navigator, 'serviceWorker', {
            value: { register: swRegister },
            configurable: true,
        });

        vi.doMock('../render/ui', () => ({ ui: uiProxy }));
        vi.doMock('../render', () => ({
            openModal: vi.fn(),
            closeModal: vi.fn(),
            setupManageModal: vi.fn(),
            renderExploreHabits: vi.fn(),
            showConfirmationModal: vi.fn(),
            renderLanguageFilter: vi.fn(),
            openEditModal: vi.fn(),
            updateNotificationUI,
        }));
        vi.doMock('../render/rotary', () => ({ setupReelRotary: vi.fn() }));
        vi.doMock('../services/habitActions', () => ({
            saveHabitFromModal: vi.fn(),
            requestHabitEndingFromModal: vi.fn(),
            requestHabitPermanentDeletion: vi.fn(),
            resetApplicationData: vi.fn(),
            handleSaveNote: vi.fn(),
            graduateHabit: vi.fn(),
            exportData: vi.fn(),
            importData: vi.fn(),
        }));
        vi.doMock('../i18n', () => ({ t: (k: string) => k, setLanguage: vi.fn() }));
        vi.doMock('../utils', async (importOriginal) => {
            const actual = await importOriginal<typeof import('../utils')>();
            return {
                ...actual,
                ensureOneSignalReady,
                setLocalPushOptIn,
                triggerHaptic: vi.fn(),
                logger: { info: vi.fn(), warn: warnSpy, error: vi.fn() },
            };
        });

        try {
            const { setupModalListeners } = await import('../listeners/modals');
            setupModalListeners();

            // Ativar toggle com falhas em requestPermission, optedIn getter e SW register
            nextOneSignal = {
                Notifications: {
                    requestPermission: vi.fn().mockRejectedValue(new Error('OS perm rejected')),
                },
                User: {
                    PushSubscription: {
                        optOut: vi.fn().mockResolvedValue(undefined),
                        get optedIn(): boolean {
                            throw new Error('optedIn unreadable');
                        },
                    },
                },
            };
            toggle.checked = true;
            toggle.dispatchEvent(new Event('change'));
            await flushAsync();

            expect(warnSpy).toHaveBeenCalledWith(
                '[Push] OneSignal requestPermission failed.',
                expect.any(Error)
            );
            expect(warnSpy).toHaveBeenCalledWith(
                '[Push] Failed to read OneSignal subscription status.',
                expect.any(Error)
            );
            expect(warnSpy).toHaveBeenCalledWith(
                '[Push] Failed to register push service worker.',
                expect.any(Error)
            );
            expect(toggle.disabled).toBe(false);

            // Desativar toggle com falha ao restaurar SW padrão
            nextOneSignal = {
                User: {
                    PushSubscription: {
                        optOut: vi.fn().mockResolvedValue(undefined),
                    },
                },
            };
            toggle.checked = false;
            toggle.dispatchEvent(new Event('change'));
            await flushAsync();

            expect(warnSpy).toHaveBeenCalledWith(
                '[Push] Failed to restore default service worker.',
                expect.any(Error)
            );
            expect(setLocalPushOptIn).toHaveBeenCalledWith(false);
            expect(toggle.disabled).toBe(false);
            expect(updateNotificationUI).toHaveBeenCalled();
        } finally {
            Object.defineProperty(globalThis, 'Notification', {
                value: origNotification,
                configurable: true,
                writable: true,
            });
            if (origSwDesc) Object.defineProperty(navigator, 'serviceWorker', origSwDesc);
            else Reflect.deleteProperty(navigator, 'serviceWorker');
            vi.doUnmock('../render/ui');
            vi.doUnmock('../render');
            vi.doUnmock('../render/rotary');
            vi.doUnmock('../services/habitActions');
            vi.doUnmock('../i18n');
            vi.doUnmock('../utils');
        }
    });

    it('AC-2 (index.tsx): registra logger.warn quando ensureOneSignalReady rejeita em background no boot', async () => {
        vi.resetModules();
        sessionStorage.clear();

        const warnSpy = vi.fn();
        const origScheduler = window.scheduler;
        const origNotification = globalThis.Notification;

        window.scheduler = {
            postTask: (cb: () => void) => {
                cb();
                return Promise.resolve();
            },
        };
        Object.defineProperty(globalThis, 'Notification', {
            value: { permission: 'granted' },
            configurable: true,
            writable: true,
        });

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
            performArchivalCheck: vi.fn(),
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
                logger: { info: vi.fn(), warn: warnSpy, error: vi.fn() },
                setupMidnightLoop: vi.fn(),
                getLocalPushOptIn: vi.fn(() => true),
                ensureOneSignalReady: vi.fn().mockRejectedValue(new Error('Boot OneSignal fail')),
            };
        });

        try {
            await import('../index');
            await flushAsync(30);

            expect(warnSpy).toHaveBeenCalledWith(
                '[Boot] OneSignal background initialization failed.',
                expect.any(Error)
            );
        } finally {
            window.scheduler = origScheduler;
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

    it('AC-3 (drag.ts, swipe.ts, rotary.ts): registra logger.warn em falhas de pointer capture e conclui limpeza', async () => {
        vi.resetModules();
        vi.doMock('../render', () => ({ renderApp: vi.fn() }));
        const utils = await import('../utils');
        const warnSpy = vi.spyOn(utils.logger, 'warn').mockImplementation(() => {});

        try {
            // 1. drag.ts (_forceReset -> releasePointerCapture lança DOMException)
            const { setupDragHandler, startDragSession, isDragging } = await import('../listeners/drag');
            const dragContainer = document.createElement('div');
            const dragCard = document.createElement('article');
            dragCard.className = 'habit-card';
            dragCard.dataset.habitId = 'h-drag';
            dragCard.dataset.time = 'Morning';
            const dragContent = document.createElement('div');
            dragContent.className = 'habit-content-wrapper';
            dragCard.appendChild(dragContent);
            dragContainer.appendChild(dragCard);
            document.body.appendChild(dragContainer);

            dragCard.releasePointerCapture = vi.fn(() => {
                throw new DOMException('Invalid pointer id', 'NotFoundError');
            });
            setupDragHandler(dragContainer);

            const dragStartEvent = new Event('pointerdown') as PointerEvent;
            Object.defineProperties(dragStartEvent, {
                pointerId: { value: 7 },
                clientX: { value: 10 },
                clientY: { value: 20 },
            });
            startDragSession(dragCard, dragContent, dragStartEvent);
            expect(isDragging()).toBe(true);

            window.dispatchEvent(new Event('pointercancel'));
            expect(isDragging()).toBe(false);
            expect(document.body.classList.contains('is-dragging-active')).toBe(false);
            expect(warnSpy).toHaveBeenCalledWith(
                '[Drag] Failed to release pointer capture.',
                expect.any(DOMException)
            );

            // 2. swipe.ts (_startSwiping setPointerCapture + _forceReset releasePointerCapture)
            const { setupSwipeHandler } = await import('../listeners/swipe');
            const swipeContainer = document.createElement('div');
            const swipeCard = document.createElement('article');
            swipeCard.className = 'habit-card';
            const swipeContent = document.createElement('div');
            swipeContent.className = 'habit-content-wrapper';
            swipeCard.appendChild(swipeContent);
            swipeContainer.appendChild(swipeCard);
            document.body.appendChild(swipeContainer);

            swipeCard.setPointerCapture = vi.fn(() => {
                throw new DOMException('Cannot capture pointer', 'InvalidStateError');
            });
            swipeCard.hasPointerCapture = vi.fn(() => true);
            swipeCard.releasePointerCapture = vi.fn(() => {
                throw new DOMException('Cannot release pointer', 'NotFoundError');
            });
            setupSwipeHandler(swipeContainer);

            const swipeDown = new Event('pointerdown', { bubbles: true }) as PointerEvent;
            Object.defineProperties(swipeDown, {
                isPrimary: { value: true },
                button: { value: 0 },
                pointerId: { value: 9 },
                clientX: { value: 100 },
                clientY: { value: 100 },
            });
            swipeContent.dispatchEvent(swipeDown);

            const swipeMove = new Event('pointermove') as PointerEvent;
            Object.defineProperties(swipeMove, {
                pointerId: { value: 9 },
                clientX: { value: 130 },
                clientY: { value: 100 },
            });
            window.dispatchEvent(swipeMove);
            window.dispatchEvent(new Event('pointercancel'));

            expect(swipeCard.classList.contains('is-swiping')).toBe(false);
            expect(document.body.classList.contains('is-interaction-active')).toBe(false);
            expect(warnSpy).toHaveBeenCalledWith(
                '[Swipe] Failed to set pointer capture.',
                expect.any(DOMException)
            );
            expect(warnSpy).toHaveBeenCalledWith(
                '[Swipe] Failed to release pointer capture.',
                expect.any(DOMException)
            );

            // 3. render/rotary.ts (endSwipe -> releasePointerCapture lança DOMException)
            const origResizeObserver = globalThis.ResizeObserver;
            class MockResizeObserver {
                observe() {}
                unobserve() {}
                disconnect() {}
            }
            vi.stubGlobal('ResizeObserver', MockResizeObserver);

            try {
                const { setupReelRotary } = await import('../render/rotary');
                const viewportEl = document.createElement('div');
                const reelEl = document.createElement('div');
                const prevBtn = document.createElement('button');
                const nextBtn = document.createElement('button');
                viewportEl.appendChild(reelEl);
                document.body.appendChild(viewportEl);

                viewportEl.setPointerCapture = vi.fn();
                viewportEl.hasPointerCapture = vi.fn(() => true);
                viewportEl.releasePointerCapture = vi.fn(() => {
                    throw new DOMException('Rotary release failed', 'NotFoundError');
                });

                setupReelRotary({
                    viewportEl,
                    reelEl,
                    prevBtn,
                    nextBtn,
                    optionsCount: 3,
                    getInitialIndex: () => 0,
                    onIndexChange: vi.fn(),
                    render: vi.fn(),
                });

                const rotaryDown = new Event('pointerdown') as PointerEvent;
                Object.defineProperties(rotaryDown, {
                    isPrimary: { value: true },
                    button: { value: 0 },
                    pointerId: { value: 11 },
                    clientX: { value: 50 },
                });
                viewportEl.dispatchEvent(rotaryDown);

                const rotaryCancel = new Event('pointercancel') as PointerEvent;
                Object.defineProperties(rotaryCancel, { pointerId: { value: 11 } });
                window.dispatchEvent(rotaryCancel);

                expect(viewportEl.classList.contains('is-interacting')).toBe(false);
                expect(document.body.classList.contains('is-interaction-active')).toBe(false);
                expect(warnSpy).toHaveBeenCalledWith(
                    '[Rotary] Failed to release pointer capture.',
                    expect.any(DOMException)
                );
            } finally {
                vi.stubGlobal('ResizeObserver', origResizeObserver);
            }

            // Aguarda eventuais requestAnimationFrame agendados pelo reset com ../render ainda mockado
            await flushAsync(30);
        } finally {
            vi.doUnmock('../render');
        }
    });

    it('AC-4 (cloud.ts, workerClient.ts, aiAnalysis.ts): emite logger.warn sem vazar syncKey e preserva fallbacks', async () => {
        const SECRET_SYNC_KEY = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

        // --- Parte 1: workerClient.ts (terminate falha no timeout) ---
        {
            vi.resetModules();
            const utils = await import('../utils');
            const warnSpy = vi.spyOn(utils.logger, 'warn').mockImplementation(() => {});
            const origWorker = globalThis.Worker;

            class ThrowingTerminateWorker {
                onmessage: ((ev: MessageEvent) => void) | null = null;
                onerror: ((ev: ErrorEvent) => void) | null = null;
                postMessage = vi.fn();
                terminate = vi.fn(() => {
                    throw new Error('terminate boom');
                });
            }
            vi.stubGlobal('Worker', ThrowingTerminateWorker);
            vi.useFakeTimers();

            try {
                const { runWorkerTask } = await import('../services/workerClient');
                const task = runWorkerTask('encrypt', { x: 1 }, { key: SECRET_SYNC_KEY, timeoutMs: 25 });
                const assertion = expect(task).rejects.toThrow('Worker timeout');
                await vi.advanceTimersByTimeAsync(30);
                await assertion;

                expect(warnSpy).toHaveBeenCalledWith(
                    '[Worker] Failed to terminate worker cleanly.',
                    expect.any(Error)
                );
                for (const args of warnSpy.mock.calls) {
                    expect(args.map(String).join(' ')).not.toContain(SECRET_SYNC_KEY);
                }
            } finally {
                vi.useRealTimers();
                vi.stubGlobal('Worker', origWorker);
            }
        }

        // --- Parte 2: services/habitActions/aiAnalysis.ts (res.json falha em resposta não-OK) ---
        {
            vi.resetModules();
            const warnSpy = vi.fn();
            const aiResponseEl = document.createElement('div');

            vi.doMock('../utils', async (importOriginal) => {
                const actual = await importOriginal<typeof import('../utils')>();
                return {
                    ...actual,
                    logger: { info: vi.fn(), warn: warnSpy, error: vi.fn() },
                };
            });
            vi.doMock('../render', () => ({
                closeModal: vi.fn(),
                showConfirmationModal: vi.fn(),
                renderAINotificationState: vi.fn(),
                openModal: vi.fn(),
            }));
            vi.doMock('../render/ui', () => ({
                ui: {
                    aiModal: document.createElement('div'),
                    aiResponse: aiResponseEl,
                    aiOptionsModal: document.createElement('div'),
                },
            }));
            vi.doMock('../services/persistence', () => ({ saveState: vi.fn(async () => {}) }));
            vi.doMock('../services/cloud', () => ({
                runWorkerTask: vi.fn(async () => ({ prompt: 'p', systemInstruction: 's' })),
                addSyncLog: vi.fn(),
            }));
            vi.doMock('../services/api', () => ({
                apiFetch: vi.fn(async () => ({
                    ok: false,
                    status: 502,
                    json: () => Promise.reject(new SyntaxError('Unexpected token <')),
                })),
            }));
            vi.doMock('../i18n', () => ({ t: (k: string) => k, getAiLanguageName: () => 'pt' }));

            try {
                const { performAIAnalysis } = await import('../services/habitActions/aiAnalysis');
                const { state: freshState } = await import('../state');
                freshState.aiDailyCount = 0;
                freshState.aiReqId = 0;

                await performAIAnalysis('daily');

                expect(warnSpy).toHaveBeenCalledWith(
                    '[AI] Failed to parse error response JSON.',
                    expect.any(SyntaxError)
                );
                expect(freshState.aiState).toBe('error');
                expect(freshState.lastAIError).toContain('Status 502');
            } finally {
                vi.doUnmock('../utils');
                vi.doUnmock('../render');
                vi.doUnmock('../render/ui');
                vi.doUnmock('../services/persistence');
                vi.doUnmock('../services/cloud');
                vi.doUnmock('../services/api');
                vi.doUnmock('../i18n');
            }
        }

        // --- Parte 3: services/cloud.ts (ETag, fallback hash, conflict backup cleanup, background sync) ---
        {
            vi.resetModules();
            const warnSpy = vi.fn();
            const origSwDesc = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
            const origSyncManager = (window as unknown as { SyncManager?: unknown }).SyncManager;

            const circularPayload: Record<string, unknown> = {};
            circularPayload.self = circularPayload;

            const validCore = {
                version: APP_VERSION,
                habits: [],
                dailyData: {},
                archives: {},
                notificationsShown: [],
                pending21DayHabitIds: [],
                pendingConsolidationHabitIds: [],
                hasOnboarded: true,
                syncLogs: [],
            };

            const mockWorkerTask = vi.fn(async (type: string, payload: unknown) => {
                if (type === 'decrypt-with-hash') throw new Error('unsupported');
                if (type === 'decrypt') {
                    return payload === 'enc-circular' ? circularPayload : validCore;
                }
                if (type === 'encrypt-json' || type === 'encrypt') return 'enc-payload';
                return {};
            });

            const mockApiFetch = vi.fn();

            vi.doMock('../utils', async (importOriginal) => {
                const actual = await importOriginal<typeof import('../utils')>();
                return {
                    ...actual,
                    logger: { info: vi.fn(), warn: warnSpy, error: vi.fn() },
                };
            });
            vi.doMock('../services/workerClient', () => ({ runWorkerTask: mockWorkerTask }));
            vi.doMock('../services/api', () => ({
                apiFetch: mockApiFetch,
                getSyncKey: vi.fn(() => SECRET_SYNC_KEY),
                hasLocalSyncKey: vi.fn(() => true),
            }));
            vi.doMock('../services/persistence', () => ({
                persistStateLocally: vi.fn(async () => {}),
                loadState: vi.fn(async () => null),
            }));
            vi.doMock('../render', () => ({
                renderApp: vi.fn(),
                showConfirmationModal: vi.fn(),
            }));
            vi.doMock('../render/ui', () => ({
                ui: { syncStatus: document.createElement('span') },
            }));
            vi.doMock('../i18n', () => ({ t: (k: string) => k }));

            try {
                const cloud = await import('../services/cloud');

                // 3a. ETag localStorage.setItem falha + decryptServerShards fallback hash com objeto circular
                const setItemSpy = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
                    throw new Error('localStorage setItem blocked');
                });
                mockApiFetch.mockResolvedValueOnce({
                    ok: true,
                    status: 200,
                    headers: new Headers({ ETag: '"etag-v1"' }),
                    json: async () => ({
                        core: 'enc-core',
                        circular: 'enc-circular',
                        lastModified: '100',
                    }),
                });

                try {
                    await cloud.downloadRemoteState();
                } finally {
                    setItemSpy.mockRestore();
                }

                expect(warnSpy).toHaveBeenCalledWith(
                    '[Sync] Failed to persist remote state ETag.',
                    expect.any(Error)
                );
                expect(warnSpy).toHaveBeenCalledWith(
                    '[Sync] Failed to compute fallback hash for circular.',
                    expect.any(TypeError)
                );

                // 3b. Conflict resolution -> clearConflictRecoveryBackup com localStorage.removeItem lançando erro
                cloud.clearSyncHashCache();
                const origRemoveItem = localStorage.removeItem.bind(localStorage);
                const removeItemSpy = vi.spyOn(localStorage, 'removeItem').mockImplementation((key: string) => {
                    if (key === 'askesis_sync_conflict_backup') {
                        throw new Error('localStorage removeItem blocked');
                    }
                    return origRemoveItem(key);
                });
                mockApiFetch
                    .mockResolvedValueOnce(
                        new Response(
                            JSON.stringify({
                                core: 'enc-core',
                                lastModified: '200',
                            }),
                            { status: 409 }
                        )
                    )
                    .mockResolvedValueOnce(new Response('{}', { status: 200 }));

                const sampleState: AppState = {
                    version: APP_VERSION,
                    lastModified: 150,
                    habits: [],
                    dailyData: { '2026-01-01': { dailySchedule: undefined } },
                    archives: {},
                    monthlyLogs: new Map(),
                    notificationsShown: [],
                    pending21DayHabitIds: [],
                    pendingConsolidationHabitIds: [],
                    hasOnboarded: true,
                    syncLogs: [],
                };

                try {
                    cloud.syncStateWithCloud(sampleState, true);
                    await flushAsync(40);
                } finally {
                    removeItemSpy.mockRestore();
                }

                expect(warnSpy).toHaveBeenCalledWith(
                    '[Sync] Failed to clear conflict recovery backup.',
                    expect.any(Error)
                );

                // 3c. performSync falha + Background Sync registration rejeita
                cloud.clearSyncHashCache();
                mockApiFetch.mockReset();
                (window as unknown as { SyncManager?: unknown }).SyncManager = class {};
                Object.defineProperty(navigator, 'serviceWorker', {
                    value: {
                        ready: Promise.resolve({
                            sync: {
                                register: vi.fn().mockRejectedValue(new Error('bg sync unavailable')),
                            },
                        }),
                    },
                    configurable: true,
                });
                mockApiFetch.mockRejectedValueOnce(new Error('Permanent sync failure'));

                cloud.syncStateWithCloud(
                    { ...sampleState, lastModified: 300, dailyData: { '2026-01-02': {} } },
                    true
                );
                await flushAsync(40);

                expect(warnSpy).toHaveBeenCalledWith(
                    '[Sync] Failed to register background sync.',
                    expect.any(Error)
                );

                // Garante que syncKey nunca vazou em nenhum log
                for (const args of warnSpy.mock.calls) {
                    expect(args.map(String).join(' ')).not.toContain(SECRET_SYNC_KEY);
                }
            } finally {
                if (origSwDesc) Object.defineProperty(navigator, 'serviceWorker', origSwDesc);
                else Reflect.deleteProperty(navigator, 'serviceWorker');
                (window as unknown as { SyncManager?: unknown }).SyncManager = origSyncManager;
                vi.doUnmock('../utils');
                vi.doUnmock('../services/workerClient');
                vi.doUnmock('../services/api');
                vi.doUnmock('../services/persistence');
                vi.doUnmock('../render');
                vi.doUnmock('../render/ui');
                vi.doUnmock('../i18n');
            }
        }
    });

    it('AC-5 (sw.js): registra console.warn nos dois importScripts falhos, mantém fallback e preserva marcadores Workbox', () => {
        const swPath = path.resolve(process.cwd(), 'sw.js');
        const swSource = fs.readFileSync(swPath, 'utf8');

        // Guardrails Workbox intactos
        expect(swSource).toContain('self.__WB_MANIFEST');
        expect(swSource).toContain('precacheAndRoute');

        const listeners: Record<string, Array<(...args: unknown[]) => unknown>> = {};
        const mockSelf = {
            location: { search: '?push=1', origin: 'https://askesis.app' },
            workbox: undefined,
            addEventListener: vi.fn((type: string, handler: (...args: unknown[]) => unknown) => {
                listeners[type] = listeners[type] || [];
                listeners[type].push(handler);
            }),
            skipWaiting: vi.fn(),
            clients: { claim: vi.fn(), matchAll: vi.fn(async () => []) },
        };
        const mockImportScripts = vi.fn((url: string) => {
            throw new Error(`Failed to import ${url}`);
        });
        const mockConsole = {
            log: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
        };

        const runSw = new Function('self', 'importScripts', 'console', swSource);
        expect(() => runSw(mockSelf, mockImportScripts, mockConsole)).not.toThrow();

        expect(mockImportScripts).toHaveBeenCalledTimes(2);
        expect(mockConsole.warn).toHaveBeenCalledWith(
            '[SW] Failed to load OneSignal SW SDK:',
            expect.any(Error)
        );
        expect(mockConsole.warn).toHaveBeenCalledWith(
            '[SW] Workbox runtime unavailable, using fallback cache:',
            expect.any(Error)
        );

        // Fallback manual continua registrando os listeners essenciais
        expect(listeners.install?.length).toBeGreaterThan(0);
        expect(listeners.activate?.length).toBeGreaterThan(0);
        expect(listeners.fetch?.length).toBeGreaterThan(0);
        expect(listeners.sync?.length).toBeGreaterThan(0);
    });

    it('AC-6 (AST): garante 0 cláusulas catch vazias em arquivos não protegidos e 0 .catch(() => {}) vazios em produção', () => {
        const rootDir = process.cwd();
        const ignoredDirs = new Set(['node_modules', 'dist', '.git', 'coverage']);
        const ignoredFiles = new Set(['vitest.setup.ts']);

        const allSourceFiles: string[] = [];
        const walk = (dir: string) => {
            for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
                if (ignoredDirs.has(ent.name)) continue;
                const fullPath = path.join(dir, ent.name);
                if (ent.isDirectory()) {
                    walk(fullPath);
                } else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(ent.name) && !ignoredFiles.has(ent.name)) {
                    allSourceFiles.push(fullPath);
                }
            }
        };
        walk(rootDir);

        expect(allSourceFiles.length).toBeGreaterThan(30);

        const emptyCatchClauses: string[] = [];
        const emptyPromiseCatches: string[] = [];

        const isTestFile = (relPath: string): boolean =>
            /(^|\/)tests\//.test(relPath) || /\.test\.(ts|tsx|js|jsx|mjs|cjs)$/.test(relPath);

        const getScriptKind = (filePath: string): ts.ScriptKind => {
            if (filePath.endsWith('.tsx')) return ts.ScriptKind.TSX;
            if (filePath.endsWith('.jsx')) return ts.ScriptKind.JSX;
            if (/\.(js|mjs|cjs)$/.test(filePath)) return ts.ScriptKind.JS;
            return ts.ScriptKind.TS;
        };

        for (const file of allSourceFiles) {
            const rel = path.relative(rootDir, file).split(path.sep).join('/');
            const source = fs.readFileSync(file, 'utf8');
            const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, getScriptKind(file));
            const prodFile = !isTestFile(rel);

            const visit = (node: ts.Node) => {
                if (ts.isCatchClause(node) && node.block.statements.length === 0) {
                    const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
                    emptyCatchClauses.push(`${rel}:${pos.line + 1}`);
                }

                if (
                    prodFile
                    && ts.isCallExpression(node)
                    && ts.isPropertyAccessExpression(node.expression)
                    && node.expression.name.text === 'catch'
                    && node.arguments.length >= 1
                ) {
                    const handler = node.arguments[0];
                    if (
                        (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler))
                        && ts.isBlock(handler.body)
                        && handler.body.statements.length === 0
                    ) {
                        const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
                        emptyPromiseCatches.push(`${rel}:${pos.line + 1}`);
                    }
                }

                ts.forEachChild(node, visit);
            };
            visit(sf);
        }

        expect(emptyCatchClauses).toEqual([]);
        expect(emptyPromiseCatches).toEqual([]);
    });
});
