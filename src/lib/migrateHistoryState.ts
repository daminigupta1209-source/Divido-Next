// Back-button entries used to carry `_divido` / `dividoXyz` markers. A tab left
// open across the rename still has those entries, and the app would not know
// them: pressing Back would get stuck. Rename the markers as they are read.
//
// Imported early in main.tsx, so its popstate listener runs before the app's.

export function migrateHistoryState(state: unknown): boolean {
  if (!state || typeof state !== 'object') return false;
  const s = state as Record<string, unknown>;
  let changed = false;
  for (const oldKey of Object.keys(s)) {
    if (!/^(_divido$|divido[A-Z])/.test(oldKey)) continue;
    const newKey = oldKey.replace('divido', 'fussky');
    if (!(newKey in s)) s[newKey] = s[oldKey];
    delete s[oldKey];
    changed = true;
  }
  return changed;
}

if (typeof window !== 'undefined') {
  const migrateCurrent = (state: unknown) => {
    // Changed in place, so later listeners on the same event see the new names.
    if (migrateHistoryState(state)) window.history.replaceState(state, '');
  };
  migrateCurrent(window.history.state);
  window.addEventListener('popstate', (e) => migrateCurrent(e.state));
}
