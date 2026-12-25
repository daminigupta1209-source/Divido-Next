// The app used to be called Divido, and its saved data lived under `divido_*`
// keys. Move anything still stored under the old names to `fussky_*`, so people
// stay signed in and keep their local data across the rename.
//
// Imported FIRST in main.tsx: other modules read storage while they load (the
// theme store, for one), so this has to run before any of them.

const OLD_KEY = /^divido(?=[_A-Z])/;

export function migrateStorageKeys(storage: Storage): void {
  // Collect first: moving keys while walking storage by index skips entries.
  const oldKeys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key && OLD_KEY.test(key)) oldKeys.push(key);
  }

  for (const oldKey of oldKeys) {
    const newKey = oldKey.replace(OLD_KEY, 'fussky');
    const value = storage.getItem(oldKey);
    if (value === null) continue;
    // Remove before writing, so large entries (groups, expenses) never need
    // twice the space.
    storage.removeItem(oldKey);
    // Already moved: an old tab wrote this again. The new key is the live one.
    if (storage.getItem(newKey) !== null) continue;
    try {
      storage.setItem(newKey, value);
    } catch {
      try { storage.setItem(oldKey, value); } catch { /* storage unavailable */ }
    }
  }
}

if (typeof window !== 'undefined') {
  try { migrateStorageKeys(window.localStorage); } catch { /* storage blocked */ }
  try { migrateStorageKeys(window.sessionStorage); } catch { /* storage blocked */ }
}
