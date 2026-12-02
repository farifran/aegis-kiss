import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { mergeHabitHistories, mergeStates } from '../../services/dataMerge/merge';
import type { AppState, Habit, HabitSchedule } from '../../state';

type LegacySchedule = { startDate: string; name?: string };

const habitScheduleArb = fc.record({
  startDate: fc.date({ min: new Date('2020-01-01T00:00:00Z'), max: new Date('2030-01-01T00:00:00Z') })
    .map(d => d.toISOString().slice(0, 10)),
  name: fc.string({ maxLength: 20 }),
});

const isoDateArb = fc.integer({ min: 1, max: 28 }).map(day => `2026-03-${String(day).padStart(2, '0')}`);

function makeHabit(id: string, startDate: string, deletedOn?: string, graduatedOn?: string): Habit {
  const schedule: HabitSchedule = {
    startDate,
    icon: 'sun',
    color: '#ff0000',
    goal: { type: 'check' },
    name: `Habit ${id}`,
    mode: 'attitudinal',
    times: ['Morning'],
    frequency: { type: 'daily' },
    scheduleAnchor: startDate,
  };
  return {
    id,
    createdOn: startDate,
    ...(deletedOn ? { deletedOn } : {}),
    ...(graduatedOn ? { graduatedOn } : {}),
    scheduleHistory: [schedule],
  };
}

function makeAppState(
  lastModified: number,
  habits: Habit[],
  monthlyLogs: Map<string, bigint>,
): AppState {
  return {
    version: 10,
    lastModified,
    habits,
    dailyData: {},
    archives: {},
    dailyDiagnoses: {},
    notificationsShown: [],
    pending21DayHabitIds: [],
    pendingConsolidationHabitIds: [],
    hasOnboarded: true,
    syncLogs: [],
    monthlyLogs,
    aiDailyCount: 0,
    aiQuotaDate: '2026-03-01',
    lastAIContextHash: null,
  };
}

const appStateTripleArb = fc.record({
  tsA: fc.integer({ min: 1000, max: 9000 }),
  tsB: fc.integer({ min: 1000, max: 9000 }),
  tsC: fc.integer({ min: 1000, max: 9000 }),
  delA: fc.option(isoDateArb, { nil: undefined }),
  delB: fc.option(isoDateArb, { nil: undefined }),
  delC: fc.option(isoDateArb, { nil: undefined }),
  gradA: fc.option(isoDateArb, { nil: undefined }),
  gradB: fc.option(isoDateArb, { nil: undefined }),
  gradC: fc.option(isoDateArb, { nil: undefined }),
  maskA: fc.bigInt({ min: 0n, max: 0xffffn }),
  maskB: fc.bigInt({ min: 0n, max: 0xffffn }),
  maskC: fc.bigInt({ min: 0n, max: 0xffffn }),
  nowMs: fc.integer({ min: 1000, max: 20000 }),
}).filter(x => x.tsA !== x.tsB && x.tsB !== x.tsC && x.tsA !== x.tsC);

function canonicalHabitSummary(state: AppState) {
  return [...state.habits]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(h => ({
      id: h.id,
      deletedOn: h.deletedOn ?? null,
      graduatedOn: h.graduatedOn ?? null,
    }));
}

function canonicalLogs(state: AppState) {
  return [...state.monthlyLogs.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}

describe('mergeHabitHistories property tests', () => {
  it('returns sorted unique startDates covering union of inputs (property test skeleton)', () => {
    fc.assert(
      fc.property(fc.array(habitScheduleArb), fc.array(habitScheduleArb), (a: LegacySchedule[], b: LegacySchedule[]) => {
        const aNorm = a.map(s => ({ ...s }));
        const bNorm = b.map(s => ({ ...s }));
        const res = mergeHabitHistories(aNorm as unknown as HabitSchedule[], bNorm as unknown as HabitSchedule[]);

        for (let i = 1; i < res.length; i++) {
          if (res[i - 1].startDate > res[i].startDate) return false;
        }

        const dates = res.map(r => r.startDate);
        const unique = new Set(dates);
        if (unique.size !== dates.length) return false;

        const union = new Set([...aNorm.map(x => x.startDate), ...bNorm.map(x => x.startDate)]);
        for (const d of union) if (!unique.has(d)) return false;

        return true;
      }),
      { numRuns: 200 },
    );
  });
});

describe('mergeStates deterministic property tests', () => {
  it('AC-1: produces identical deterministic output with and without explicit nowMs', async () => {
    const local = makeAppState(1500, [makeHabit('h-1', '2026-03-01')], new Map([['h-1_2026-03', 0b0101n]]));
    const incoming = makeAppState(2000, [makeHabit('h-1', '2026-03-01', '2026-03-10')], new Map([['h-1_2026-03', 0b1010n]]));

    const withNow1 = await mergeStates(local, incoming, { nowMs: 5000 });
    const withNow2 = await mergeStates(local, incoming, { nowMs: 5000 });
    expect(withNow1).toEqual(withNow2);
    expect(withNow1.lastModified).toBe(5001);

    const withoutNow1 = await mergeStates(local, incoming);
    const withoutNow2 = await mergeStates(local, incoming);
    expect(withoutNow1).toEqual(withoutNow2);
    expect(withoutNow1.lastModified).toBe(2001);
  });

  it('AC-2: mergeStates is commutative and idempotent across habits, tombstones, and bitmasks', async () => {
    await fc.assert(
      fc.asyncProperty(appStateTripleArb, async (x) => {
        const a = makeAppState(x.tsA, [makeHabit('h-shared', '2026-03-01', x.delA, x.gradA), makeHabit('h-a', '2026-03-01')], new Map([['h-shared_2026-03', x.maskA]]));
        const b = makeAppState(x.tsB, [makeHabit('h-shared', '2026-03-01', x.delB, x.gradB), makeHabit('h-b', '2026-03-01')], new Map([['h-shared_2026-03', x.maskB]]));

        const ab = await mergeStates(a, b, { nowMs: x.nowMs });
        const ba = await mergeStates(b, a, { nowMs: x.nowMs });

        expect(canonicalHabitSummary(ab)).toEqual(canonicalHabitSummary(ba));
        expect(canonicalLogs(ab)).toEqual(canonicalLogs(ba));
        expect(ab.lastModified).toBe(ba.lastModified);

        const abb = await mergeStates(ab, b, { nowMs: x.nowMs });
        expect(canonicalHabitSummary(abb)).toEqual(canonicalHabitSummary(ab));
        expect(canonicalLogs(abb)).toEqual(canonicalLogs(ab));
      }),
      { numRuns: 100 },
    );
  });

  it('AC-3: mergeStates is associative and ignores non-finite nowMs via deterministic fallback', async () => {
    const a0 = makeAppState(1200, [makeHabit('h-1', '2026-03-01')], new Map([['h-1_2026-03', 1n]]));
    const b0 = makeAppState(1800, [makeHabit('h-1', '2026-03-01')], new Map([['h-1_2026-03', 2n]]));
    const nanMerged = await mergeStates(a0, b0, { nowMs: Number.NaN });
    expect(nanMerged.lastModified).toBe(1801);

    await fc.assert(
      fc.asyncProperty(appStateTripleArb, async (x) => {
        // Slots disjuntos (dias 1, 2 e 3) + tombstones garantem associatividade mesmo com avanço de lastModified no LWW
        const slotA = (x.maskA & 7n);
        const slotB = (x.maskB & 7n) << 9n;
        const slotC = (x.maskC & 7n) << 18n;
        const a = makeAppState(x.tsA, [makeHabit('h-shared', '2026-03-01', x.delA, x.gradA)], new Map([['h-shared_2026-03', slotA]]));
        const b = makeAppState(x.tsB, [makeHabit('h-shared', '2026-03-01', x.delB, x.gradB)], new Map([['h-shared_2026-03', slotB]]));
        const c = makeAppState(x.tsC, [makeHabit('h-shared', '2026-03-01', x.delC, x.gradC)], new Map([['h-shared_2026-03', slotC]]));

        const ab_c = await mergeStates(await mergeStates(a, b, { nowMs: x.nowMs }), c, { nowMs: x.nowMs });
        const a_bc = await mergeStates(a, await mergeStates(b, c, { nowMs: x.nowMs }), { nowMs: x.nowMs });

        expect(canonicalHabitSummary(ab_c)).toEqual(canonicalHabitSummary(a_bc));
        expect(canonicalLogs(ab_c)).toEqual(canonicalLogs(a_bc));
      }),
      { numRuns: 100 },
    );
  });
});
