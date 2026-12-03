import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../render', () => ({
    closeModal: vi.fn(),
    showConfirmationModal: vi.fn(),
    renderAINotificationState: vi.fn(),
    clearHabitDomCache: vi.fn(),
    updateDayVisuals: vi.fn(),
    openModal: vi.fn()
}));

vi.mock('../render/ui', () => ({
    ui: { manageModal: document.createElement('div') }
}));

vi.mock('../i18n', () => ({
    t: (key: string) => key,
    getTimeOfDayName: (time: string) => time,
    formatDate: () => 'date',
    formatList: (items: string[]) => items.join(', '),
    getAiLanguageName: () => 'pt'
}));

vi.mock('./persistence', () => ({
    loadState: vi.fn(async () => null),
    saveState: vi.fn(async () => {}),
    clearLocalPersistence: vi.fn(async () => {})
}));

vi.mock('./cloud', () => ({
    runWorkerTask: vi.fn(async () => ({})),
    addSyncLog: vi.fn()
}));

vi.mock('./api', () => ({
    apiFetch: vi.fn(async () => ({ ok: true, status: 200, text: async () => '' })),
    clearKey: vi.fn()
}));

describe('import/export round-trip', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('rehidrata monthlyLogsSerialized antes do loadState', async () => {
        const { importData } = await import('./habitActions');
        const { loadState } = await import('./persistence');

        const originalCreate = document.createElement.bind(document);
        let fileInput: HTMLInputElement | null = null;
        vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
            const el = originalCreate(tag);
            if (tag === 'input') fileInput = el as HTMLInputElement;
            return el;
        });

        importData();

        const payload = {
            version: 10,
            habits: [{ id: 'h1', createdOn: '2024-01-01', scheduleHistory: [] }],
            monthlyLogsSerialized: [['h1_2024-01', '0x1']]
        };

        const file = new File([JSON.stringify(payload)], 'backup.json', { type: 'application/json' });
        Object.defineProperty(fileInput!, 'files', { value: [file], configurable: true });

        await (fileInput as unknown as HTMLInputElement)?.onchange?.({ target: fileInput } as unknown as Event);
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(loadState).toHaveBeenCalled();
        const arg = vi.mocked(loadState).mock.calls[0][0] as unknown as { monthlyLogs: Record<string, string> };
        expect(arg.monthlyLogs).toEqual({ 'h1_2024-01': '0x1' });
    });

    it('AC-1: ignora chaves perigosas em monthlyLogsSerialized e rejeita payloads malformados sem chamar loadState', async () => {
        const { importData, exportData } = await import('./habitActions');
        const { loadState } = await import('./persistence');
        const { showConfirmationModal } = await import('../render');
        const { HabitService } = await import('./HabitService');

        const originalCreate = document.createElement.bind(document);
        let fileInput: HTMLInputElement | null = null;
        vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
            const el = originalCreate(tag);
            if (tag === 'input') fileInput = el as HTMLInputElement;
            return el;
        });

        // 1. Payload válido com chave __proto__ em monthlyLogsSerialized
        importData();
        const safePayload = {
            version: 11,
            habits: [{ id: 'h1', createdOn: '2024-01-01', scheduleHistory: [{ name: '<b>Ler</b>', icon: 'bad-icon', color: 'red' }] }],
            monthlyLogsSerialized: [['__proto__', '0xdead'], ['constructor', '0xbeef'], ['h1_2024-01', '0x3']]
        };
        const validFile = new File([JSON.stringify(safePayload)], 'safe.json', { type: 'application/json' });
        Object.defineProperty(fileInput!, 'files', { value: [validFile], configurable: true });
        await fileInput?.onchange?.({ target: fileInput } as unknown as Event);

        expect(loadState).toHaveBeenCalledTimes(1);
        const loaded = vi.mocked(loadState).mock.calls[0][0] as unknown as {
            habits: Array<{ scheduleHistory: Array<{ name: string; icon: string; color: string }> }>;
            monthlyLogs: Record<string, string>;
        };
        expect(loaded.habits[0].scheduleHistory[0]).toEqual({ name: 'bLer/b', icon: '❓', color: '#808080' });
        expect(loaded.monthlyLogs).toEqual({ 'h1_2024-01': '0x3' });
        expect(Object.prototype.hasOwnProperty.call(loaded.monthlyLogs, '__proto__')).toBe(false);
        expect(Object.prototype.hasOwnProperty.call(loaded.monthlyLogs, 'constructor')).toBe(false);

        // 2. Payloads malformados: null, scheduleHistory com primitivo e tupla de log inválida
        const malformedPayloads: unknown[] = [
            null,
            { version: 11, habits: [{ id: 'h1', scheduleHistory: ['not-an-object'] }] },
            { version: 11, habits: [{ id: 'h1', scheduleHistory: [] }], monthlyLogsSerialized: [['only-one']] }
        ];

        for (const bad of malformedPayloads) {
            vi.mocked(loadState).mockClear();
            vi.mocked(showConfirmationModal).mockClear();
            importData();
            const badFile = new File([JSON.stringify(bad)], 'bad.json', { type: 'application/json' });
            Object.defineProperty(fileInput!, 'files', { value: [badFile], configurable: true });
            await fileInput?.onchange?.({ target: fileInput } as unknown as Event);

            expect(loadState).not.toHaveBeenCalled();
            expect(showConfirmationModal).toHaveBeenCalledWith(
                'importError',
                expect.any(Function),
                expect.objectContaining({ title: 'importError', confirmButtonStyle: 'danger' })
            );
        }

        // 3. exportData inclui monthlyLogsSerialized tipado quando há logs
        vi.spyOn(HabitService, 'serializeLogsForCloud').mockReturnValue([['h1_2024-01', '0x7']]);
        let capturedBlob: Blob | null = null;
        vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
            capturedBlob = obj as Blob;
            return 'blob:test';
        });
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

        exportData();
        expect(capturedBlob).not.toBeNull();
        const exportedJson = JSON.parse(await capturedBlob!.text()) as { monthlyLogsSerialized?: [string, string][] };
        expect(exportedJson.monthlyLogsSerialized).toEqual([['h1_2024-01', '0x7']]);
    });
});
