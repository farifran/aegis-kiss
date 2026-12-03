/**
 * @license
 * SPDX-License-Identifier: MIT
 */

/**
 * @file services/habitActions/io.ts
 * @description Import/export de dados em formato JSON.
 */

import { AppState, getPersistableState } from '../../state';
import { getTodayUTCIso, sanitizeText } from '../../utils';
import { closeModal, showConfirmationModal } from '../../render';
import { ui } from '../../render/ui';
import { saveState, loadState } from '../persistence';
import { HabitService } from '../HabitService';
import { sanitizeHabitIcon } from '../../data/icons';
import { t } from '../../i18n';
import { emitRenderApp, emitHabitsChanged } from '../../events';

type RawRecord = Record<string, unknown>;
type RawHabitEntry = RawRecord & { id: string; scheduleHistory: RawRecord[] };
type ExportedAppState = AppState & { monthlyLogsSerialized?: [string, string][] };

const FORBIDDEN_LOG_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isRecord(value: unknown): value is RawRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRawHabitEntry(value: unknown): value is RawHabitEntry {
    return (
        isRecord(value)
        && typeof value.id === 'string'
        && value.id.length > 0
        && Array.isArray(value.scheduleHistory)
        && value.scheduleHistory.every(isRecord)
    );
}

function isLoadableBackupState(value: unknown): value is AppState {
    return isRecord(value) && typeof value.version === 'number' && Array.isArray(value.habits);
}

export function importData() {
    const input = document.createElement('input'); input.type = 'file'; input.accept = 'application/json';
    input.onchange = async (e) => {
        const file = (e.target as HTMLInputElement).files?.[0]; if (!file) return;
        try {
            const parsed: unknown = JSON.parse(await file.text());
            if (
                isRecord(parsed)
                && typeof parsed.version === 'number'
                && Number.isFinite(parsed.version)
                && parsed.version > 0
                && Array.isArray(parsed.habits)
                && parsed.habits.every(isRawHabitEntry)
            ) {
                // SECURITY FIX: Sanitize imported habit data to prevent Stored XSS via malicious JSON.
                parsed.habits.forEach((h) => {
                    h.scheduleHistory.forEach((s) => {
                        s.icon = sanitizeHabitIcon(typeof s.icon === 'string' ? s.icon : '', '❓');
                        if (typeof s.name === 'string' && s.name) s.name = sanitizeText(s.name, 60);
                        if (typeof s.color === 'string' && s.color && !/^#[0-9a-fA-F]{3,8}$/.test(s.color)) {
                            s.color = '#808080';
                        }
                    });
                });
                // FIX: Rehidratar monthlyLogsSerialized antes do loadState
                if (parsed.monthlyLogsSerialized !== undefined) {
                    if (!Array.isArray(parsed.monthlyLogsSerialized)) {
                        throw new Error('Invalid monthlyLogsSerialized format');
                    }
                    if (parsed.monthlyLogsSerialized.length > 0) {
                        const logsMap: Record<string, string> = {};
                        for (const entry of parsed.monthlyLogsSerialized) {
                            if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || typeof entry[1] !== 'string') {
                                throw new Error('Invalid serialized log tuple');
                            }
                            const [k, v] = entry;
                            if (FORBIDDEN_LOG_KEYS.has(k)) continue;
                            logsMap[k] = v;
                        }
                        parsed.monthlyLogs = logsMap;
                    }
                }
                if (!isLoadableBackupState(parsed)) {
                    throw new Error('Invalid backup state structure');
                }
                await loadState(parsed); await saveState(); emitRenderApp(); emitHabitsChanged(); closeModal(ui.manageModal); showConfirmationModal(t('importSuccess'), () => {}, { title: t('privacyLabel'), confirmText: 'OK', hideCancel: true });
            } else {
                throw new Error('Invalid backup payload');
            }
        } catch { showConfirmationModal(t('importError'), () => {}, { title: t('importError'), confirmText: 'OK', hideCancel: true, confirmButtonStyle: 'danger' }); }
    };
    input.click();
}

export function exportData() {
    const stateToExport = getPersistableState();
    const logs = HabitService.serializeLogsForCloud();
    const exportPayload: ExportedAppState = logs.length > 0
        ? { ...stateToExport, monthlyLogsSerialized: logs }
        : stateToExport;
    const blob = new Blob([JSON.stringify(exportPayload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = `askesis-backup-${getTodayUTCIso()}.json`; a.click(); URL.revokeObjectURL(url);
}
