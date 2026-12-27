import { describe, expect, it } from 'vitest';
import { migrateHistoryState } from './migrateHistoryState';

describe('migrateHistoryState', () => {
  it('renames the old markers in place and keeps everything else', () => {
    const state = { _divido: true, uiState: { view: 'friends' }, dividoNonGroupProfile: true, dvBell: true };
    expect(migrateHistoryState(state)).toBe(true);
    expect(state).toEqual({ _fussky: true, uiState: { view: 'friends' }, fusskyNonGroupProfile: true, dvBell: true });
  });

  it('leaves new entries, and entries that are not ours, alone', () => {
    const state = { _fussky: true, uiState: {} };
    expect(migrateHistoryState(state)).toBe(false);
    expect(state).toEqual({ _fussky: true, uiState: {} });
    expect(migrateHistoryState(null)).toBe(false);
    expect(migrateHistoryState('x')).toBe(false);
  });
});
