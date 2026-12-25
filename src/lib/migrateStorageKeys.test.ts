import { describe, expect, it } from 'vitest';
import { migrateStorageKeys } from './migrateStorageKeys';

function fakeStorage(initial: Record<string, string>, failOn?: string) {
  const map = new Map(Object.entries(initial));
  const storage = {
    get length() { return map.size; },
    key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (k === failOn) throw new Error('QuotaExceededError');
      map.set(k, v);
    },
    removeItem: (k: string) => { map.delete(k); },
    clear: () => map.clear(),
  } as Storage;
  return { storage, dump: () => Object.fromEntries(map) };
}

describe('migrateStorageKeys', () => {
  it('moves every old key, including per-group and camelCase ones', () => {
    const { storage, dump } = fakeStorage({
      divido_username: 'Asha',
      divido_groups: '[{"id":"g1"}]',
      'divido_identity_gid-1': 'Asha',
      dividoDismissedPeople: '["x"]',
    });
    migrateStorageKeys(storage);
    expect(dump()).toEqual({
      fussky_username: 'Asha',
      fussky_groups: '[{"id":"g1"}]',
      'fussky_identity_gid-1': 'Asha',
      fusskyDismissedPeople: '["x"]',
    });
  });

  it('leaves unrelated keys alone', () => {
    const before = { 'sb-abc-auth-token': 't', dv_ng_person: 'p', dividend: '1' };
    const { storage, dump } = fakeStorage(before);
    migrateStorageKeys(storage);
    expect(dump()).toEqual(before);
  });

  it('keeps the new value when both exist, and is safe to run again', () => {
    const { storage, dump } = fakeStorage({ divido_theme: 'sunset', fussky_theme: 'lavender' });
    migrateStorageKeys(storage);
    migrateStorageKeys(storage);
    expect(dump()).toEqual({ fussky_theme: 'lavender' });
  });

  it('keeps an empty value', () => {
    const { storage, dump } = fakeStorage({ divido_email: '' });
    migrateStorageKeys(storage);
    expect(dump()).toEqual({ fussky_email: '' });
  });

  it('puts the old key back if the new one cannot be written', () => {
    const { storage, dump } = fakeStorage({ divido_groups: '[1]', divido_email: 'a@b.c' }, 'fussky_groups');
    migrateStorageKeys(storage);
    expect(dump()).toEqual({ divido_groups: '[1]', fussky_email: 'a@b.c' });
  });
});
