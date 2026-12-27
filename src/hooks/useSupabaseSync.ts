import { useEffect, useRef, useState, useMemo } from 'react';
import { supabase, uploadAttachment } from '../lib/supabaseClient';
import { Group, Expense } from '../lib/types';
import { checkIfDemoMode } from '../lib/demoMode';
import { isLegacyRenameLog, titleCaseName } from '../lib/utils';
import { rowToExpenseFields, expenseToRow, diffExpenseRow } from '../lib/expenseSchema';
import { dropShadowedLeftRows } from '../lib/identity';
import { reportError } from '../lib/monitoring';

// Fresh hidden person id for a new name-only member, so two people who share a
// name in different groups stay separate. Signed-in members are left null and
// identified by their email instead.
const genPersonId = (): string =>
  (typeof crypto !== 'undefined' && (crypto as any).randomUUID)
    ? (crypto as any).randomUUID()
    : `pid-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

// When the "same person" prompt links a new member to an existing person, it
// stashes that person's id here keyed by `${groupId}::${name}`. On insert we
// consume it (link → shared id) or fall back to a fresh id (a new, separate
// person). Race-free: the id is chosen before the member is added.
const pickPersonId = (groupId: string | number, name: string): string => {
  try {
    const raw = localStorage.getItem('fussky_person_link');
    const map = raw ? JSON.parse(raw) : {};
    const key = `${groupId}::${name}`;
    if (map[key]) {
      const v = map[key];
      delete map[key];
      localStorage.setItem('fussky_person_link', JSON.stringify(map));
      return v;
    }
  } catch { /* ignore */ }
  return genPersonId();
};

// A group is born with a temporary local id (Date.now()+Math.random(), a float
// far above any real DB id) and is later reassigned a permanent Supabase id.
// Any expense saved carrying the old temp id would otherwise be stranded — it no
// longer matches its group, breaking balances and getting dropped on reload. We
// persist temp->DB id remaps here so stranded expenses can always be re-linked,
// even across sessions/reloads.
// PostgREST caps a single response (default 1000 rows), so a bare select silently
// truncates big ledgers. Page through with .range() until a short page comes back.
const PAGE_SIZE = 1000;
async function fetchAllRows(
  page: (from: number, to: number) => PromiseLike<{ data: any[] | null; error: any }>
): Promise<{ data: any[] | null; error: any }> {
  const all: any[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await page(from, from + PAGE_SIZE - 1);
    if (error || !data) return { data: null, error: error || new Error('empty page') };
    all.push(...data);
    if (data.length < PAGE_SIZE) return { data: all, error: null };
  }
}

// A sync lock older than this is treated as abandoned (tab crashed/reloaded
// mid-upload) so a group can never be stuck un-syncable for the whole tab session.
const SYNC_LOCK_TTL_MS = 60_000;
const isSyncLockActive = (key: string): boolean => {
  const v = sessionStorage.getItem(key);
  if (!v) return false;
  const t = Number(v);
  return Number.isFinite(t) ? Date.now() - t < SYNC_LOCK_TTL_MS : false;
};

const GID_MAP_KEY = 'fussky_gid_map';
const isTempGroupId = (id: any): boolean => Number(id) > 2147483647;

const rememberGidRemap = (tempId: any, dbId: any): void => {
  try {
    if (!isTempGroupId(tempId) || dbId == null || isTempGroupId(dbId)) return;
    const map = JSON.parse(localStorage.getItem(GID_MAP_KEY) || '{}');
    map[String(tempId)] = dbId;
    localStorage.setItem(GID_MAP_KEY, JSON.stringify(map));
  } catch { /* ignore */ }
};

// Member renames shown on screen before the cloud rename finishes. The sync
// must not mistake the new name for a NEW member and insert a duplicate row.
const pendingRenames = new Map<string, number>();
export const markPendingRename = (groupId: string | number, newName: string) => {
  pendingRenames.set(`${groupId}|${newName}`, Date.now() + 60000);
};
const isPendingRename = (groupId: string | number, name: string): boolean => {
  const until = pendingRenames.get(`${groupId}|${name}`);
  if (!until) return false;
  if (Date.now() > until) { pendingRenames.delete(`${groupId}|${name}`); return false; }
  return true;
};

export const getGidRemap = (): Record<string, any> => {
  try {
    return JSON.parse(localStorage.getItem(GID_MAP_KEY) || '{}');
  } catch {
    return {};
  }
};

interface UseSupabaseSyncProps {
  groups: Group[];
  setGroups: React.Dispatch<React.SetStateAction<Group[]>>;
  expenses: Expense[];
  setExpenses: React.Dispatch<React.SetStateAction<Expense[]>>;
  selectedId: string | number | null;
  setSelectedId: React.Dispatch<React.SetStateAction<string | number | null>>;
  isAuthenticated: boolean;
  me: string;
  setMatchPrompt: React.Dispatch<React.SetStateAction<any>>;
  userEmail: string;
  userMetadata: Record<string, any>;
  setUserMetadata: React.Dispatch<React.SetStateAction<Record<string, any>>>;
}

export function useSupabaseSync({
  groups,
  setGroups,
  expenses,
  setExpenses,
  selectedId,
  setSelectedId,
  isAuthenticated,
  me,
  setMatchPrompt,
  userEmail,
  userMetadata,
  setUserMetadata,
}: UseSupabaseSyncProps) {
  // A guest (no real signed-in email) is fully local — the cloud-sync engine must
  // not run for them, or it corrupts their local group list.
  const hasCloudSession = !!userEmail;
  const prevGroupsRef = useRef<Group[]>([]);
  const prevExpensesRef = useRef<Expense[]>([]);
  const groupsRef = useRef(groups);
  const selectedIdRef = useRef(selectedId);
  const initialLoadDoneRef = useRef(false);
  const [loadTrigger, setLoadTrigger] = useState(0);
  const initializedRef = useRef(false);
  // Monotonic id of the latest cloud load; older in-flight loads discard their result.
  const loadSeqRef = useRef(0);
  // Re-entrancy guards: sync passes must not overlap (they share the baseline refs).
  const groupSyncRunningRef = useRef(false);
  const groupSyncDirtyRef = useRef(false);
  const expenseSyncRunningRef = useRef(false);
  const expenseSyncDirtyRef = useRef(false);
  // Bumped whenever a cloud load replaces the baselines. A sync pass that was
  // in flight across a load diffed against the OLD baseline and holds OLD state,
  // so it must not write its stale snapshot back over the fresh one (that
  // turned another device's member rename into a "new member" next pass).
  const baselineGenRef = useRef(0);
  // The same generation as STATE, so it lands in the same render as the groups/
  // expenses that load produced. A sync effect whose render predates the latest
  // load (React can flush a queued effect after the load already swapped the
  // baseline) holds pre-load state against a post-load baseline - it must skip;
  // the load's own render runs a fresh pass.
  const [baselineGen, setBaselineGen] = useState(0);

  const [isOnline, setIsOnline] = useState(navigator.onLine);
  const [isInitialLoadDone, setIsInitialLoadDone] = useState(false);
  // True once a real cloud load has populated data. Used to avoid wiping already
  // loaded groups when a later refresh pass momentarily returns an empty
  // membership list (a transient result that caused groups to flash empty).
  const hasSyncedOnceRef = useRef(false);

  useEffect(() => {
    const handleOnlineStatus = () => setIsOnline(true);
    const handleOfflineStatus = () => setIsOnline(false);
    window.addEventListener('online', handleOnlineStatus);
    window.addEventListener('offline', handleOfflineStatus);
    return () => {
      window.removeEventListener('online', handleOnlineStatus);
      window.removeEventListener('offline', handleOfflineStatus);
    };
  }, []);

  const syncStatus = useMemo<'synced' | 'syncing' | 'offline' | 'demo'>(() => {
    if (checkIfDemoMode()) return 'demo';
    if (!isOnline) return 'offline';
    const normalize = (arr: Group[]) =>
      arr.map(g => ({
        id: g.id,
        name: g.name,
        currency: g.currency,
        emoji: g.emoji || null,
        simplifyDebts: !!g.simplifyDebts,
      }));
    const nonDraft = groups.filter(g => g.name.trim() !== '' && !g.pendingSync);
    const nonDraftPrev = prevGroupsRef.current.filter(g => g.name.trim() !== '' && !g.pendingSync);
    const hasUnsyncedGroups = JSON.stringify(normalize(nonDraft)) !== JSON.stringify(normalize(nonDraftPrev));
    const hasUnsyncedExpenses = JSON.stringify(expenses) !== JSON.stringify(prevExpensesRef.current);
    return (hasUnsyncedGroups || hasUnsyncedExpenses) ? 'syncing' : 'synced';
  }, [groups, expenses, isOnline]);

  if (!initializedRef.current) {
    try {
      const savedGroups = localStorage.getItem('fussky_last_synced_groups') || localStorage.getItem('fussky_groups');
      if (savedGroups) prevGroupsRef.current = JSON.parse(savedGroups);
      const savedExpenses = localStorage.getItem('fussky_last_synced_expenses') || localStorage.getItem('fussky_expenses');
      if (savedExpenses) prevExpensesRef.current = JSON.parse(savedExpenses);
    } catch (e) {
      console.error('Error loading last synced state:', e);
    }
    initializedRef.current = true;
  }

  useEffect(() => {
    groupsRef.current = groups;
  }, [groups]);

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  // Safety net: the "Syncing ledger..." loader is gated on isInitialLoadDone.
  // If the cloud load stalls for any reason (slow network, an early-return path,
  // a diff that never converges), never trap the user on that screen — resolve
  // the gate after a short timeout so the app falls through to cached data.
  useEffect(() => {
    if (!isAuthenticated || !hasCloudSession || isInitialLoadDone) return;
    const t = setTimeout(() => {
      if (!initialLoadDoneRef.current) {
        console.warn('Initial cloud load did not complete in time — rendering cached data.');
        initialLoadDoneRef.current = true;
        setIsInitialLoadDone(true);
      }
    }, 4000);
    return () => clearTimeout(t);
  }, [isAuthenticated, hasCloudSession, isInitialLoadDone]);

  // Load data from Supabase on authentication / guest invite join
  useEffect(() => {
    if (checkIfDemoMode() || !isAuthenticated || !hasCloudSession) {
      initialLoadDoneRef.current = true;
      setIsInitialLoadDone(true);
      return;
    }

    const loadSeq = ++loadSeqRef.current;
    const loadData = async () => {
      try {
        if (!navigator.onLine) {
          if (import.meta.env.DEV) console.log('Offline. Skipping cloud load.');
          // Resolve the gate so the app renders cached data instead of hanging
          // on the "Syncing ledger..." loader while offline.
          initialLoadDoneRef.current = true;
          setIsInitialLoadDone(true);
          return;
        }
        const normalizeGroupsForDiff = (arr: Group[]) =>
          arr.map(g => ({
            id: g.id,
            name: g.name,
            currency: g.currency,
            emoji: g.emoji || null,
            simplifyDebts: !!g.simplifyDebts,
          }));

        const nonDraftGroups = groups.filter(g => g.name.trim() !== '' && !g.pendingSync);
        const nonDraftPrevGroups = prevGroupsRef.current.filter(g => g.name.trim() !== '' && !g.pendingSync);
        // A real-DB-id group present locally but absent from the last-synced
        // snapshot is a group we just JOINED (via an invite) or that otherwise
        // appeared from the server — real ids only ever come FROM the server, so
        // it needs a LOAD, not protection. Excluding these newly-appeared groups
        // from the "unsynced" check stops the guard from permanently blocking an
        // invitee's expenses from ever loading. Genuine local edits/removals to
        // groups that ARE in the snapshot are still protected.
        const prevGroupIds = new Set(nonDraftPrevGroups.map(g => g.id));
        const localGroupsForDiff = nonDraftGroups.filter(g => prevGroupIds.has(g.id as number));
        const hasUnsyncedGroups = JSON.stringify(normalizeGroupsForDiff(localGroupsForDiff)) !== JSON.stringify(normalizeGroupsForDiff(nonDraftPrevGroups));
        const hasUnsyncedExpenses = JSON.stringify(expenses) !== JSON.stringify(prevExpensesRef.current);
        if (hasUnsyncedGroups || hasUnsyncedExpenses) {
          if (import.meta.env.DEV) console.log('Unsynced offline changes detected. Proceeding with pull-and-field-merge.', 'groups mismatch:', hasUnsyncedGroups, 'expenses mismatch:', hasUnsyncedExpenses);
        }
        const { data: { session } } = await supabase.auth.getSession();
        
        let groupIds: any[] = [];
        let memberRecords: any[] = [];

        const resolvedEmail = session?.user?.email || (import.meta.env.DEV && localStorage.getItem('fussky_e2e_testing') === 'true' ? localStorage.getItem('fussky_mock_email') : null);
        if (resolvedEmail) {
          // 1. Fetch group memberships for this user
          const { data: userMems, error: memsErr } = await supabase
            .from('group_members')
            .select('group_id, groups(*)')
            .eq('user_email', resolvedEmail);

          // A failed fetch is NOT "member of no groups". Treating it as empty
          // dropped every group expense locally, and the expense pass then
          // deleted them from the cloud. Keep the cached data, as below (:373).
          if (memsErr || !userMems) {
            console.error('Failed to load group memberships; keeping cached data:', memsErr);
            reportError(memsErr ?? new Error('group_members returned no data'), { where: 'sync.loadMemberships' });
            if (loadSeq !== loadSeqRef.current) return;
            initialLoadDoneRef.current = true;
            setIsInitialLoadDone(true);
            return;
          }

          if (userMems) {
            memberRecords = userMems;
            groupIds = userMems.map((r: any) => r.group_id).filter(Boolean);
          }
        }

        // If guest mode (no session email), load the invite group details specifically
        if (groupIds.length === 0) {
          const urlParams = new URLSearchParams(window.location.search);
          const inviteGroupId = urlParams.get('joinGroupId') || selectedIdRef.current;
          
          // Group ids are permanent UUID strings — any non-empty, non-STANDALONE
          // value is a real group to load.
          const isValidDbId = !!inviteGroupId && inviteGroupId !== 'STANDALONE';

          if (isValidDbId) {
            const { data: gp, error: gpErr } = await supabase
              .from('groups')
              .select('*')
              .eq('id', inviteGroupId)
              .single();

            // PGRST116 = no such row (deleted / not visible): a real "none".
            // Any other error is a failed fetch - keep cached data.
            if (gpErr && gpErr.code !== 'PGRST116') {
              console.error('Failed to load invite group; keeping cached data:', gpErr);
              if (loadSeq !== loadSeqRef.current) return;
              initialLoadDoneRef.current = true;
              setIsInitialLoadDone(true);
              return;
            }

            if (gp) {
              groupIds = [gp.id];
              memberRecords = [{ group_id: gp.id, groups: gp }];
            }
          }
        }

        if (groupIds.length === 0) {
          if (!resolvedEmail) {
            initialLoadDoneRef.current = true;
            setIsInitialLoadDone(true);
            return;
          }
          // If we've already loaded real data, an empty membership result on a
          // later refresh pass is almost certainly transient — don't wipe the
          // loaded groups (that caused the "groups flash empty" glitch). Only
          // clear on the very first load, when the user genuinely has none.
          if (hasSyncedOnceRef.current) {
            initialLoadDoneRef.current = true;
            setIsInitialLoadDone(true);
            return;
          }
          const unsynced = groups.filter(g => g.pendingSync);
          setGroups(unsynced);
          // Keep local-only expenses that belong to no synced group: non-group
          // (STANDALONE) ones and any on a still-unsynced group. Previously this
          // wiped them to [], so a user whose only data is non-group expenses lost
          // them from view on load until a manual restore.
          const unsyncedIds = new Set(unsynced.map(g => String(g.id)));
          setExpenses(expenses.filter(e => e && (String(e.gId) === 'STANDALONE' || unsyncedIds.has(String(e.gId)))));
          initialLoadDoneRef.current = true;
          setIsInitialLoadDone(true);
          return;
        }

        // 2 & 3. Fetch all members and expenses of these groups in parallel
        const [membersRes, expensesRes] = await Promise.all([
          fetchAllRows((from, to) =>
            supabase
              .from('group_members')
              .select('*')
              .in('group_id', groupIds)
              .order('id', { ascending: true })
              .range(from, to)
          ),
          fetchAllRows((from, to) =>
            supabase
              .from('expenses')
              .select('*')
              .in('group_id', groupIds)
              .order('id', { ascending: true })
              .range(from, to)
          ),
        ]);

        // A newer load started while we awaited — our result is stale; applying it
        // could overwrite fresher state, so drop it (the newer run owns the gate).
        if (loadSeq !== loadSeqRef.current) return;

        const allMembers = membersRes.data;
        const membersErr = membersRes.error;
        const expenseRecords = expensesRes.data;
        const expenseErr = expensesRes.error;

        if (membersErr || !allMembers || expenseErr || !expenseRecords) {
          // Don't leave the user stranded on the loader if a fetch fails —
          // fall through to whatever cached data we already have.
          initialLoadDoneRef.current = true;
          setIsInitialLoadDone(true);
          return;
        }

        // 4. Map groups
        const loadedGroups: Group[] = [];
        const idToGroup = new Map<number, any>();
        memberRecords.forEach((r: any) => {
          if (r.groups) {
            idToGroup.set(r.groups.id, r.groups);
          }
        });

        // Self-Healing Database Cleanup: Automatically find and delete duplicate member rows
        // (e.g., active row alongside left row with matching clean name) to prevent double-rendering.
        const duplicateMemsToDelete: number[] = [];
        idToGroup.forEach((group: any) => {
          const groupMems = allMembers.filter((m: any) => m.group_id === group.id);
          const nameMap = new Map<string, any[]>();
          groupMems.forEach((m: any) => {
            const cleanName = m.name.replace(/\s*\(Left\)$/i, '').toLowerCase();
            if (!nameMap.has(cleanName)) nameMap.set(cleanName, []);
            nameMap.get(cleanName)!.push(m);
          });
          // Only ever delete a stale "(Left)" row that is shadowed by an ACTIVE row
          // of the same name. Two live rows sharing a name are never deleted here —
          // they may be two real people, and the display layer already collapses
          // same-named members.
          nameMap.forEach((rows) => {
            if (rows.length < 2) return;
            const isLeft = (r: any) => r.name.toLowerCase().endsWith(' (left)');
            if (!rows.some((r) => !isLeft(r))) return;
            rows.filter(isLeft).forEach((r) => duplicateMemsToDelete.push(r.id));
          });
        });

        if (duplicateMemsToDelete.length > 0) {
          supabase
            .from('group_members')
            .delete()
            .in('id', duplicateMemsToDelete)
            .then(({ error }) => {
              if (error) console.error('Failed to run duplicate members database cleanup:', error);
              else setLoadTrigger(prev => prev + 1);
            });
        }

        // Self-Healing: collapse duplicate GROUPS (same name) that slipped in
        // from a slow-network sync retry or a second device creating the same
        // group before it had synced. Safety rules so this never loses data:
        //   * a group holding any expenses is NEVER deleted;
        //   * at least one group per name is always kept.
        // So we only ever remove empty twins — exactly the phantom "parel"/
        // "Kota" style duplicates.
        const expenseCountByGroup = new Map<number, number>();
        expenseRecords.forEach((e: any) => {
          expenseCountByGroup.set(e.group_id, (expenseCountByGroup.get(e.group_id) || 0) + 1);
        });
        const groupsByCleanName = new Map<string, any[]>();
        idToGroup.forEach((group: any) => {
          const key = String(group.name || '').trim().toLowerCase();
          if (!key) return;
          if (!groupsByCleanName.has(key)) groupsByCleanName.set(key, []);
          groupsByCleanName.get(key)!.push(group);
        });
        const duplicateGroupsToDelete: number[] = [];
        // Only groups that contain nobody but me can be auto-removed: a same-named
        // empty group that another person owns/was added to (e.g. a friend just
        // created "Trip" and added me) must never be deleted out from under them.
        const memberCountByGroup = new Map<any, number>();
        allMembers.forEach((m: any) => {
          memberCountByGroup.set(m.group_id, (memberCountByGroup.get(m.group_id) || 0) + 1);
        });
        const isMyOnlyGroup = (gr: any) => (memberCountByGroup.get(gr.id) || 0) <= 1;
        groupsByCleanName.forEach((grps) => {
          if (grps.length < 2) return;
          const empty = grps.filter((gr) => (expenseCountByGroup.get(gr.id) || 0) === 0 && isMyOnlyGroup(gr));
          const withExpenses = grps.filter((gr) => (expenseCountByGroup.get(gr.id) || 0) > 0);
          if (withExpenses.length > 0) {
            // A real copy with data exists — drop every empty twin.
            empty.forEach((gr) => duplicateGroupsToDelete.push(gr.id));
          } else {
            // All copies are empty — keep the oldest (smallest id), drop the rest.
            [...empty]
              .sort((a, b) => Number(a.id) - Number(b.id))
              .slice(1)
              .forEach((gr) => duplicateGroupsToDelete.push(gr.id));
          }
        });

        if (duplicateGroupsToDelete.length > 0) {
          Promise.all([
            supabase.from('group_members').delete().in('group_id', duplicateGroupsToDelete),
            supabase.from('expenses').delete().in('group_id', duplicateGroupsToDelete),
          ]).then(async () => {
            const { error } = await supabase.from('groups').delete().in('id', duplicateGroupsToDelete);
            if (error) console.error('Failed to run duplicate groups cleanup:', error);
            else setLoadTrigger((prev) => prev + 1);
          });
        }

        const currentEmail = session?.user?.email?.toLowerCase() || '';
        idToGroup.forEach((group: any) => {
          // Don't render a duplicate we're about to delete — avoids a flash of
          // the phantom group before the cleanup reload lands.
          if (duplicateGroupsToDelete.includes(group.id)) return;
          const groupMems = allMembers.filter((m: any) => m.group_id === group.id);
          const activeMems = dropShadowedLeftRows(groupMems.filter((m: any) => !m.link_request_email || !m.is_pending || m.name.endsWith(' (Left)')));
          
          // Normalize all-caps display names (e.g. a Google "VANDANA GUPTA") to
          // Title Case for display. Matching stays case-insensitive, so this is
          // display-only and never changes balances.
          const members = Array.from(new Set(activeMems.map((m: any) => titleCaseName(m.name))));

          // Build the hidden identity for each member name: prefer an explicit
          // person_id, else the signed-in email, else fall back to the name
          // itself (legacy members keep merging by name — no behaviour change).
          const memberIdentities: Record<string, string> = {};
          activeMems.forEach((m: any) => {
            const displayName = titleCaseName(m.name);
            const cleanName = displayName.replace(/\s*\(Left\)$/i, '');
            // Email is the strongest identity (a real signed-in account), then the
            // stored person_id, then the raw name (legacy members merge by name).
            // Priority: the joined account email, then the invite_email supplied
            // when they were added (so an as-yet-unjoined invitee is already keyed
            // by their email), then the hidden person_id, then the raw name.
            const identity = (m.user_email ? m.user_email.toLowerCase() : '')
              || (m.invite_email ? m.invite_email.toLowerCase() : '')
              || m.person_id
              || cleanName;
            if (!memberIdentities[displayName]) memberIdentities[displayName] = identity;
          });

          // Permanent per-row key (api/add_member_key.sql). Absent until that
          // migration is run — then the group simply has no memberKeys.
          const memberKeys: Record<string, string> = {};
          activeMems.forEach((m: any) => {
            const displayName = titleCaseName(m.name);
            if (m.member_key && !memberKeys[displayName]) memberKeys[displayName] = String(m.member_key);
          });

          // Hydrate this device's identity for this group from the account, so a
          // person's per-group name (e.g. "didi") resolves correctly on ANY device
          // — not only the one where they first claimed it.
          if (currentEmail) {
            // Prefer my live row: after a rejoin through a new spot my old
            // "(Left)" row still carries my email and, being older, sorts first.
            const mine = groupMems.filter((m: any) => m.user_email?.toLowerCase() === currentEmail);
            const myRow = mine.find((m: any) => !/\(Left\)\s*$/i.test(String(m.name || '')) && !m.is_removed)
              || mine.find((m: any) => !m.is_removed) || mine[0];
            if (myRow?.name) {
              localStorage.setItem(`fussky_identity_${group.id}`, myRow.name.replace(/\s*\(Left\)$/i, ''));
            }
          }
          // A member is truly pending only if:
          // 1. DB says is_pending AND
          // 2. They have NOT been linked to any user_email (no one claimed them) AND
          // 3. They are NOT the currently logged-in user AND
          // 4. They are not a "(Left)" member
          // The roster dedupes by display name, so a pending row sharing a name
          // with a joined row (e.g. the admin added again by email) is the same
          // roster entry — joined wins, or the admin shows up under Pending.
          const joinedNames = new Set(activeMems
            .filter((m: any) => m.user_email && !m.is_pending && !m.name.endsWith(' (Left)'))
            .map((m: any) => titleCaseName(m.name).toLowerCase()));
          const pendingMembers = Array.from(new Set(activeMems.filter((m: any) => {
            if (!m.is_pending || m.name.endsWith(' (Left)')) return false;
            if (joinedNames.has(titleCaseName(m.name).toLowerCase())) return false;
            // If this member has user_email set, they've been claimed — not pending
            if (m.user_email) return false;
            // If this member's name matches the current user (me), not pending
            if (currentEmail && m.user_email?.toLowerCase() === currentEmail) return false;
            return true;
          }).map((m: any) => titleCaseName(m.name))));

          const pendingLinkRequests = groupMems
            .filter((m: any) => m.link_request_email && m.is_pending)
            .map((m: any) => ({
              id: m.id,
              placeholderName: m.name,
              requestName: m.link_request_name || m.link_request_email.split('@')[0],
              requestEmail: m.link_request_email,
            }));

          const isDuplicate = loadedGroups.some(g => 
            g.name.trim().toLowerCase() === group.name.trim().toLowerCase() &&
            JSON.stringify([...g.members].sort()) === JSON.stringify([...members].sort())
          );
          if (!isDuplicate) {
            loadedGroups.push({
              id: group.id,
              name: group.name,
              currency: group.currency || '₹',
              emoji: group.emoji || undefined,
              simplifyDebts: group.simplify_debts || false,
              createdDate: group.created_date || (group.created_at ? String(group.created_at).split('T')[0] : undefined),
              members,
              pendingMembers,
              pendingLinkRequests,
              memberIdentities,
              ...(Object.keys(memberKeys).length > 0 ? { memberKeys } : {}),
              removedMembers: activeMems.filter((m: any) => m.is_removed).map((m: any) => titleCaseName(m.name)),
              isDirect: !!group.is_direct,
            });
          }

          // Redundant auto-heal removed to prevent race conditions resetting is_pending for re-invited members.
        });

        // Sync remote UPI IDs from group members into local userMetadata so they
        // appear automatically. Keyed by the owner's EMAIL (never the display name:
        // same-named people would clobber each other and the payer could autofill
        // the WRONG person's UPI). Only members with a real email own a synced UPI;
        // the pay screens resolve name -> email before reading this (see `upiFor`).
        const upiUpdates: Record<string, string> = {};
        allMembers.forEach((m: any) => {
          const email = (m.user_email || '').trim().toLowerCase();
          if (m.upi_id && email) {
            upiUpdates[email] = m.upi_id;
          }
        });

        if (Object.keys(upiUpdates).length > 0) {
          setUserMetadata((prev) => {
            let changed = false;
            const next = { ...prev };
            for (const [key, upi] of Object.entries(upiUpdates)) {
              if (next[key]?.upiId !== upi) {
                next[key] = { ...next[key], upiId: upi };
                changed = true;
              }
            }
            return changed ? next : prev;
          });
        }

        // 5. Map expenses — field mapping lives in ONE place (lib/expenseSchema)
        // shared by load/save/diff, so a new column can't be half-wired. id and
        // timestamp are handled here (timestamp derives from DB created_at).
        const loadedExpenses: Expense[] = expenseRecords.map((e: any) => ({
          id: e.id,
          timestamp: e.created_at ? new Date(e.created_at).getTime() : 0,
          ...rowToExpenseFields(e),
        }) as Expense);

        // Safety: backup current local data before overwriting with cloud data
        try {
          const localGroups = localStorage.getItem('fussky_groups');
          const localExpenses = localStorage.getItem('fussky_expenses');
          if (localGroups) localStorage.setItem('fussky_backup_groups', localGroups);
          if (localExpenses) localStorage.setItem('fussky_backup_expenses', localExpenses);
        } catch (e) { /* quota exceeded — ignore */ }

        const unsynced = groups.filter(g => g.pendingSync);
        // Deduplicate: if a local not-yet-synced group has the same name as a group
        // fetched from the database, the sync succeeded. Remove the local copy so it
        // doesn't double-render.
        const cleanUnsynced = unsynced.filter(u => {
          const alreadySynced = loadedGroups.some(l => 
            l.name.trim().toLowerCase() === u.name.trim().toLowerCase()
          );
          return !alreadySynced;
        });

        // Prevent race conditions: ensure the currently selected group is never lost during a sync merge
        const currentSelectedId = selectedIdRef.current;
        const selectedLocalGroup = groupsRef.current.find(g => String(g.id) === String(currentSelectedId));
        if (selectedLocalGroup && !loadedGroups.some(l => String(l.id) === String(selectedLocalGroup.id) || l.name.trim().toLowerCase() === selectedLocalGroup.name.trim().toLowerCase())) {
          loadedGroups.push(selectedLocalGroup);
        }

        // 3-way field merge for groups
        const prevGroupsMap = new Map(prevGroupsRef.current.map(g => [String(g.id), g]));
        const localGroupsMap = new Map(groups.map(g => [String(g.id), g]));
        
        const fieldMergedGroups = loadedGroups.map(cloudGrp => {
          const localGrp = localGroupsMap.get(String(cloudGrp.id));
          const prevGrp = prevGroupsMap.get(String(cloudGrp.id));
          if (!localGrp || !prevGrp) return cloudGrp;

          const merged: any = { ...cloudGrp };
          const editableFields: (keyof Group)[] = ['name', 'currency', 'emoji', 'simplifyDebts', 'createdDate'];
          for (const key of editableFields) {
            if (JSON.stringify(localGrp[key]) !== JSON.stringify(prevGrp[key])) {
              merged[key] = localGrp[key];
            }
          }
          return merged as Group;
        });

        const mergedGroups = [...cleanUnsynced, ...fieldMergedGroups];

        // Merge: keep any local expenses that are NOT in the cloud yet (pending upload)
        // These have temporary IDs (timestamp-based, > 2147483647) or belong to unsynced groups
        const cloudExpenseIds = new Set(loadedExpenses.map((e: any) => String(e.id)));
        // Heal any expense stranded on a temp (pre-sync) group id using the
        // recorded temp->DB map, BEFORE the belongsToSyncedGroup filter — otherwise
        // a stranded expense matches no synced group and gets silently dropped.
        const gidMap = getGidRemap();
        const healedExpenses = expenses.map(e => {
          const mapped = gidMap[String(e.gId)];
          return mapped != null && String(mapped) !== String(e.gId) ? { ...e, gId: mapped } : e;
        });
        // Ids the cloud had at our last sync — used to tell a genuine local
        // pending-insert apart from something that was synced then DELETED
        // remotely (by another device/user). Without this, a delete gets
        // re-kept here and then re-uploaded on the next sync → deletions
        // silently resurrect for everyone.
        const lastSyncedExpenseIds = new Set(prevExpensesRef.current.map((e: any) => String(e.id)));
        const localOnlyExpenses = healedExpenses.filter(e => {
          // Keep if this expense doesn't exist in cloud AND belongs to a valid group
          if (cloudExpenseIds.has(String(e.id))) return false; // already in cloud
          if (e.gId === 'STANDALONE') return true; // standalone expenses are local-only
          // Was synced before but is now gone from the cloud → deleted remotely.
          // Don't resurrect it (and don't let the next sync re-insert it).
          if (lastSyncedExpenseIds.has(String(e.id))) return false;
          // Check if it belongs to an unsynced group (temp ID) or a synced group
          const belongsToSyncedGroup = mergedGroups.some(g => String(g.id) === String(e.gId));
          return belongsToSyncedGroup;
        });
        // 3-way field merge for expenses
        const prevExpensesMap = new Map(prevExpensesRef.current.map((e: any) => [String(e.id), e]));
        const localExpensesMap = new Map(healedExpenses.map((e: any) => [String(e.id), e]));
        
        const fieldMergedExpenses = loadedExpenses.map((cloudExp: any) => {
          const localExp = localExpensesMap.get(String(cloudExp.id));
          const prevExp = prevExpensesMap.get(String(cloudExp.id));
          if (!localExp || !prevExp) return cloudExp;

          const merged: any = { ...cloudExp };
          const editableFields: (keyof Expense)[] = ['title', 'amt', 'paid', 'date', 'mode', 'splitters', 'shares', 'category', 'currency', 'notes', 'attachments', 'isRecurring', 'recurrence', 'nextOccurrence'];
          for (const key of editableFields) {
            if (JSON.stringify(localExp[key]) !== JSON.stringify(prevExp[key])) {
              merged[key] = localExp[key];
            }
          }
          return merged as Expense;
        });

        // Drop legacy "X is now Y" name-change log rows so they can't reappear
        // from a local cache or re-upload after being deleted.
        const mergedExpenses = [...fieldMergedExpenses, ...localOnlyExpenses].filter((e) => !isLegacyRenameLog(e));

        baselineGenRef.current++;
        setBaselineGen(baselineGenRef.current);
        prevGroupsRef.current = loadedGroups;
        localStorage.setItem('fussky_last_synced_groups', JSON.stringify(loadedGroups));
        prevExpensesRef.current = loadedExpenses;
        localStorage.setItem('fussky_last_synced_expenses', JSON.stringify(loadedExpenses));

        // Functional update: keep any group created locally while this load was in
        // flight (not yet in the reconciled list) instead of overwriting it — groups
        // created here (pendingSync) AND groups just joined from an invite link
        // (those used to vanish, bouncing a first-time invitee back to home).
        setGroups((latest) => {
          const mergedGroupIds = new Set(mergedGroups.map((g) => String(g.id)));
          // "Known" = present when the load began; those were already reconciled
          // (including being dropped as duplicates of a synced group).
          const knownIds = new Set(groups.map((g) => String(g.id)));
          const concurrentGroups = latest.filter((g) =>
            !knownIds.has(String(g.id)) && !mergedGroupIds.has(String(g.id)));
          return concurrentGroups.length ? [...mergedGroups, ...concurrentGroups] : mergedGroups;
        });
        // Preserve any brand-new local expense added DURING this async load
        // (after the effect captured `expenses`): it's in the latest state but
        // not in the reconciled array, and was never synced (not in cloud, not
        // in the last-synced baseline). Overwriting with mergedExpenses alone
        // would silently drop it. Use a functional update to read the latest.
        setExpenses((latest) => {
          const mergedIds = new Set(mergedExpenses.map((e: any) => String(e.id)));
          const concurrentAdds = latest.filter((e: any) =>
            !mergedIds.has(String(e.id)) &&
            !cloudExpenseIds.has(String(e.id)) &&
            !lastSyncedExpenseIds.has(String(e.id)) &&
            !isLegacyRenameLog(e)
          );
          return concurrentAdds.length ? [...mergedExpenses, ...concurrentAdds] : mergedExpenses;
        });
        hasSyncedOnceRef.current = true;
        initialLoadDoneRef.current = true;
        setIsInitialLoadDone(true);
      } catch (err) {
        console.error('Failed to load cloud database:', err);
        // Never trap the user on the loader — render cached data on failure.
        initialLoadDoneRef.current = true;
        setIsInitialLoadDone(true);
      }
    };

    loadData();
  }, [isAuthenticated, hasCloudSession, setGroups, setExpenses, loadTrigger]);

  // Realtime: detect when a friend joins, updates name, or creates expenses and sync immediately
  useEffect(() => {
    if (checkIfDemoMode()) return;
    if (!hasCloudSession) return;
    if (!isAuthenticated && typeof selectedIdRef.current !== 'number') return;

    // The subscription receives EVERY change on these tables across the whole
    // database. Reloading the entire account on each one (incl. strangers'
    // activity in unrelated groups) is wasteful, so:
    //   1. Ignore changes that don't touch one of my groups (or me directly).
    //   2. Debounce, so a burst of writes collapses into a single reload.
    const myEmail = (userEmail || '').toLowerCase();
    const myGroupIds = () => new Set(groupsRef.current.map((g) => String(g.id)));
    // undefined group id (e.g. a DELETE without full replica identity) -> can't
    // tell, so reload to stay correct rather than risk missing a change.
    const affectsMyGroups = (gid: any) =>
      gid === undefined || gid === null ? true : myGroupIds().has(String(gid));

    let reloadTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleReload = () => {
      if (reloadTimer) clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => {
        reloadTimer = null;
        setLoadTrigger((prev) => prev + 1);
      }, 500);
    };

    const channel = supabase
      .channel('fussky_realtime_sync')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'group_members' }, async (payload) => {
        const newRow = payload.new as any;
        const oldRow = payload.old as any;
        const gid = newRow?.group_id ?? oldRow?.group_id;
        // A row that names my email is relevant even if the group isn't in my
        // list yet (e.g. I'm being added/matched into a brand-new group).
        const involvesMe = !!myEmail && [newRow?.user_email, newRow?.link_request_email, oldRow?.user_email]
          .some((e: any) => e && String(e).toLowerCase() === myEmail);
        if (!affectsMyGroups(gid) && !involvesMe) return;

        // If it was a new user requesting to match a placeholder, trigger matching popup
        if (payload.eventType === 'INSERT') {
          if (newRow.is_pending && newRow.user_email && !newRow.name.toLowerCase().endsWith(' (left)')) {
            const { data: { session } } = await supabase.auth.getSession();
            if (session?.user?.email && newRow.user_email !== session.user.email) {
              const myGroup = groupsRef.current.find(g => String(g.id) === String(newRow.group_id));
              if (myGroup) {
                const { data: allMems } = await supabase
                  .from('group_members')
                  .select('id, name, is_pending')
                  .eq('group_id', newRow.group_id)
                  .eq('is_pending', true);
                if (allMems && allMems.length > 0) {
                  setMatchPrompt({
                    newMemberName: newRow.name,
                    newMemberEmail: newRow.user_email,
                    newMemberRecordId: newRow.id,
                    groupId: newRow.group_id,
                    groupName: myGroup.name,
                    pendingPlaceholders: allMems.map((m: any) => ({ id: m.id, name: m.name })),
                  });
                }
              }
            }
          }
        }
        scheduleReload();
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'expenses' }, (payload) => {
        const gid = (payload.new as any)?.group_id ?? (payload.old as any)?.group_id;
        if (!affectsMyGroups(gid)) return;
        scheduleReload();
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'groups' }, (payload) => {
        const id = (payload.new as any)?.id ?? (payload.old as any)?.id;
        if (!affectsMyGroups(id)) return;
        scheduleReload();
      })
      .subscribe();

    return () => {
      if (reloadTimer) clearTimeout(reloadTimer);
      supabase.removeChannel(channel);
    };
  }, [isAuthenticated, hasCloudSession, setGroups, setMatchPrompt, setLoadTrigger, userEmail]);

  // Sync groups to Supabase in real-time
  useEffect(() => {
    if (checkIfDemoMode() || !isAuthenticated || !hasCloudSession) return;
    if (!navigator.onLine) return;

    const syncGroups = async () => {
      try {
        const genAtStart = baselineGen;
        if (baselineGenRef.current !== genAtStart) return; // pre-load state - see baselineGen
        const prev = prevGroupsRef.current;
        const curr = groups;
        // Advance the group baseline - unless a cloud load replaced it mid-pass.
        // Then keep the fresh one and only add groups this pass created (their
        // inserts aren't repeatable). Field updates this pass sent that the load
        // missed just get re-sent next pass, which is harmless.
        const commitGroupBaseline = (synced: Group[]) => {
          let next = synced;
          if (baselineGenRef.current !== genAtStart) {
            const fresh = prevGroupsRef.current;
            const freshIds = new Set(fresh.map((g) => String(g.id)));
            const prevIds = new Set(prev.map((g) => String(g.id)));
            next = [...fresh, ...synced.filter((g) => !freshIds.has(String(g.id)) && !prevIds.has(String(g.id)))];
          }
          prevGroupsRef.current = next;
          localStorage.setItem('fussky_last_synced_groups', JSON.stringify(next));
        };

        const { data: { session } } = await supabase.auth.getSession();
        let userEmail = session?.user?.email;

        if (!userEmail && import.meta.env.DEV && localStorage.getItem('fussky_e2e_testing') === 'true') {
          userEmail = localStorage.getItem('fussky_mock_email') || 'e2e-test-guest@fussky.test';
        }

        // If guest (no email) and we have groups, do not try to sync groups (they cannot create groups)
        if (!userEmail && groups.length > 0 && prev.length === 0) {
          // If loading for first time as guest, skip syncing to prevent overwriting
          prevGroupsRef.current = groups;
          localStorage.setItem('fussky_last_synced_groups', JSON.stringify(groups));
          return;
        }

        // Groups are only deleted explicitly from the UI via handleDeleteGroup, never via auto-diffing.

        // 2. Find inserted or updated groups
        let localStateUpdated = false;
        const nextGroups = [...curr];
        let nextExpenses = [...expenses];
        let nextSelectedId = selectedId;

        for (let i = 0; i < nextGroups.length; i++) {
          const g = nextGroups[i];
          if (g.id === 'STANDALONE') continue;
          const old = prev.find(p => p.id === g.id);
          if (!old) {
            if (!g.name || g.name.trim() === '') {
              continue;
            }

            // Only groups CREATED on this device (pendingSync) need inserting. A
            // group that isn't flagged but also isn't in our synced snapshot was
            // JOINED via an invite / appeared from the server — inserting it would
            // trigger a duplicate-key 409, so skip; it gets folded into
            // prevGroupsRef at the end of this pass, unblocking the cloud load.
            if (!g.pendingSync) {
              continue;
            }

            // Sync Lock: skip if this temporary group is already uploading in another active task
            const lockKey = `fussky_syncing_${g.id}`;
            if (isSyncLockActive(lockKey)) {
              if (import.meta.env.DEV) console.log(`Group ${g.name} (temp ID: ${g.id}) is already syncing. Skipping duplicate request.`);
              continue;
            }

            // Set the sync lock
            sessionStorage.setItem(lockKey, String(Date.now()));

            try {
              // Save-time duplicate guard. A freshly-created group can reach
              // this insert twice — a slow-network sync retry that fires before
              // the first insert's real id has propagated back into local
              // state, or a second device creating the same-named group. The
              // type-time name check (CreateGroupView) only sees THIS device's
              // in-memory list, so it can't catch either case. Before inserting,
              // ask the cloud whether a group with this exact name that I
              // already belong to exists; if so, adopt it instead of creating a
              // twin.
              if (userEmail) {
                const { data: myMemberships } = await supabase
                  .from('group_members')
                  .select('group_id, groups(id, name)')
                  .eq('user_email', userEmail);
                const existing = (myMemberships || []).find((r: any) =>
                  r.groups && String(r.groups.name || '').trim().toLowerCase() === g.name.trim().toLowerCase()
                );
                if (existing) {
                  sessionStorage.removeItem(lockKey);
                  const adoptedId = existing.group_id;
                  const oldGroupId = g.id;
                  rememberGidRemap(oldGroupId, adoptedId);
                  nextGroups[i] = { ...g, id: adoptedId, pendingSync: false };
                  nextExpenses = nextExpenses.map((exp) =>
                    String(exp.gId) === String(oldGroupId) ? { ...exp, gId: adoptedId } : exp
                  );
                  if (String(nextSelectedId) === String(oldGroupId)) {
                    nextSelectedId = adoptedId;
                  }
                  localStateUpdated = true;
                  continue;
                }
              }

              // Insert new group with its PERMANENT client-generated id (no
              // temp->DB swap anymore — the id we send is the id forever).
              const insertId = g.id;
              let { data, error } = await supabase
                .from('groups')
                .insert({
                  id: insertId,
                  name: g.name,
                  currency: g.currency,
                  emoji: g.emoji,
                  simplify_debts: g.simplifyDebts,
                  created_date: g.createdDate,
                  is_direct: g.isDirect || false,
                })
                .select();

              // Duplicate key: a previous pass already inserted this group row but
              // failed before its members landed. Treat the row as present and fall
              // through to (re)create members, otherwise the group is stuck forever.
              let groupAlreadyExisted = false;
              if (error && (error as any).code === '23505') {
                groupAlreadyExisted = true;
                data = [{ id: insertId }] as any;
                error = null;
              }

              if (error) {
                sessionStorage.removeItem(lockKey); // release lock on failure
                throw error;
              }

              if (data && data[0]) {
                sessionStorage.removeItem(lockKey); // release lock on success
                const newGroupId = data[0].id;
              const oldGroupId = g.id;
              rememberGidRemap(oldGroupId, newGroupId);

              // Link creator and other group members
              const memberInserts = g.members.map((m, idx) => {
                const isMe = m.toLowerCase() === me.toLowerCase() || idx === 0;
                // An email supplied at creation (memberIdentities) becomes the
                // member's invite_email so they auto-claim on join.
                const id = g.memberIdentities?.[m];
                const inviteEmail = (!isMe && typeof id === 'string' && id.includes('@')) ? id.toLowerCase() : null;
                return {
                  group_id: newGroupId,
                  name: m,
                  user_email: isMe ? userEmail : null,
                  is_pending: !isMe,
                  invite_email: inviteEmail,
                  upi_id: isMe ? (userMetadata[me]?.upiId || null) : null,
                  // Me is identified by email; other name-only members get their
                  // own hidden id so same-named people never merge across groups.
                  person_id: isMe || inviteEmail ? null : genPersonId(),
                };
              });
              // On a retry, members may already exist — don't insert them twice.
              let skipMembers = false;
              if (groupAlreadyExisted) {
                const { count } = await supabase
                  .from('group_members')
                  .select('id', { count: 'exact', head: true })
                  .eq('group_id', newGroupId);
                skipMembers = (count || 0) > 0;
              }
              if (!skipMembers) {
                const { error: memErr } = await supabase.from('group_members').insert(memberInserts);
                if (memErr) throw memErr;
              }

              // Update in local state variables. The id is unchanged (we sent it),
              // so clearing pendingSync is the meaningful change — it marks the
              // group as now living in the cloud.
              nextGroups[i] = { ...g, id: newGroupId, pendingSync: false };

              // Rewrite associated expenses to map from oldGroupId to newGroupId
              // (a no-op when ids match, kept for the id-adoption edge case).
              nextExpenses = nextExpenses.map(exp =>
                String(exp.gId) === String(oldGroupId) ? { ...exp, gId: newGroupId } : exp
              );

              // Rewrite selectedId if it was the old group ID
              if (String(nextSelectedId) === String(oldGroupId)) {
                nextSelectedId = newGroupId;
              }
              localStateUpdated = true;
            }
          } catch (err) {
            sessionStorage.removeItem(lockKey);
            throw err;
          }
          } else {
            // Partial update: send only the group fields that changed vs the
            // baseline, so one device renaming the group can't overwrite a
            // currency/emoji another device changed (RISK 1, group version).
            {
              const gUpdates: Record<string, any> = {};
              if (old.name !== g.name) gUpdates.name = g.name;
              if (old.currency !== g.currency) gUpdates.currency = g.currency;
              if (old.emoji !== g.emoji) gUpdates.emoji = g.emoji;
              if (old.simplifyDebts !== g.simplifyDebts) gUpdates.simplify_debts = g.simplifyDebts;
              if (Object.keys(gUpdates).length > 0) {
                const { error } = await supabase.from('groups').update(gUpdates).eq('id', g.id);
                if (error) throw error;
              }
            }

            if (old.createdDate !== g.createdDate && g.createdDate) {
              // Separate non-fatal update: requires the created_date column
              // (ALTER TABLE groups ADD COLUMN created_date date;)
              const { error: dateErr } = await supabase
                .from('groups')
                .update({ created_date: g.createdDate })
                .eq('id', g.id);
              if (dateErr) console.error('Failed to sync group formed date:', dateErr);
            }

            // Compare members to find new ones (ignore left members and existing name-variants)
            let newMembers = g.members.filter(m => !m.endsWith(' (Left)') && !old.members.includes(m) && !old.members.includes(m + ' (Left)') && !isPendingRename(g.id, m));
            if (newMembers.length > 0) {
              // The local diff alone can't be trusted: a cloud load landing mid-pass
              // can leave the baseline holding a member's OLD name while state holds
              // the new one, so a rename made on ANOTHER device (e.g. someone
              // changing their profile name) looks like a brand-new member here.
              // Ask the cloud first and drop anyone already in the group — by name,
              // email, person_id or member_key — so a rename never inserts a twin.
              const { data: cloudRows, error: rowsErr } = await supabase
                .from('group_members')
                .select('name, user_email, invite_email, person_id, member_key')
                .eq('group_id', g.id);
              if (rowsErr) throw rowsErr;
              const norm = (s: any) => String(s || '').trim().toLowerCase();
              newMembers = newMembers.filter((m) => {
                const ident = norm(g.memberIdentities?.[m]);
                const key = g.memberKeys?.[m];
                return !(cloudRows || []).some((r: any) =>
                  norm(r.name) === norm(m) ||
                  (ident && (norm(r.user_email) === ident || norm(r.invite_email) === ident || norm(r.person_id) === ident)) ||
                  (key && r.member_key === key));
              });
            }
            if (newMembers.length > 0) {
              const memberInserts = newMembers.map(m => {
                // If this member was added with an email, memberIdentities[m] holds
                // it — store it as invite_email so they auto-claim on join, and skip
                // the hidden person_id (their email IS their identity).
                const id = g.memberIdentities?.[m];
                const inviteEmail = (typeof id === 'string' && id.includes('@')) ? id.toLowerCase() : null;
                return {
                  group_id: g.id,
                  name: m,
                  is_pending: true,
                  invite_email: inviteEmail,
                  person_id: inviteEmail ? null : pickPersonId(g.id, m),
                };
              });
              const { error: memErr } = await supabase.from('group_members').insert(memberInserts);
              if (memErr) throw memErr;
            }
          }
        }

        if (localStateUpdated) {
          // Deduplicate nextGroups to prevent temporary copies from remaining alongside synced copies
          const uniqueNextGroups: Group[] = [];
          const seenGroupIds = new Set<any>();
          for (const g of nextGroups) {
            if (g.id) {
              if (seenGroupIds.has(g.id)) continue;
              seenGroupIds.add(g.id);
            }
            uniqueNextGroups.push(g);
          }

          const syncedGroups = uniqueNextGroups.filter(g => g.name.trim() !== '' && !g.pendingSync);
          commitGroupBaseline(syncedGroups);
          // The expense baseline is owned by the expense pass. This pass only
          // remaps gIds locally and uploads no expenses, so writing ALL local
          // expenses as "synced" here hid unsent ones from the expense pass.

          // Apply as functional updates against the LATEST state: this pass awaited
          // network calls, so `curr`/`expenses` may be stale and a plain set would
          // silently discard edits made while it ran.
          const idRemap = new Map<string, any>();
          const patched = new Map<string, any>();
          nextGroups.forEach((ng, i) => {
            const og = curr[i];
            if (og && ng !== og) {
              patched.set(String(og.id), ng.id);
              if (String(og.id) !== String(ng.id)) idRemap.set(String(og.id), ng.id);
            }
          });
          setGroups((latest) => {
            const seen = new Set<string>();
            const out: Group[] = [];
            for (const lg of latest) {
              const g = patched.has(String(lg.id))
                ? { ...lg, id: patched.get(String(lg.id)), pendingSync: false }
                : lg;
              if (g.id) {
                if (seen.has(String(g.id))) continue;
                seen.add(String(g.id));
              }
              out.push(g);
            }
            return out;
          });
          if (idRemap.size > 0) {
            setExpenses((latest) =>
              latest.map((e) => (idRemap.has(String(e.gId)) ? { ...e, gId: idRemap.get(String(e.gId)) } : e))
            );
            setSelectedId((cur) => (cur != null && idRemap.has(String(cur)) ? idRemap.get(String(cur)) : cur));
          } else {
            // A group just reached the cloud. Its expenses were held back (FK) and
            // the expense pass doesn't watch `groups` - re-run it so they upload.
            setExpenses((latest) => [...latest]);
          }
        } else {
          commitGroupBaseline(groups.filter(g => g.name.trim() !== '' && !g.pendingSync));
        }
        // Trigger load data once queue is fully caught up
        if (!initialLoadDoneRef.current) {
          setLoadTrigger(prev => prev + 1);
        }
      } catch (err) {
        console.error('Failed to sync groups to cloud (will retry when online):', err);
      }
    };

    // Never run two passes at once (they share the baseline refs). If state
    // changed mid-run, queue exactly one follow-up pass with the latest state.
    if (groupSyncRunningRef.current) {
      groupSyncDirtyRef.current = true;
      return;
    }
    groupSyncRunningRef.current = true;
    syncGroups().finally(() => {
      groupSyncRunningRef.current = false;
      if (groupSyncDirtyRef.current) {
        groupSyncDirtyRef.current = false;
        setGroups((prev) => [...prev]);
      }
    });
  }, [groups, expenses, selectedId, isAuthenticated, hasCloudSession, me, setGroups, setExpenses, setSelectedId, baselineGen]);

  // Sync expenses to Supabase in real-time
  useEffect(() => {
    if (checkIfDemoMode() || !isAuthenticated || !hasCloudSession) return;
    if (!navigator.onLine) return;

    const syncExpenses = async () => {
      try {
        const genAtStart = baselineGen;
        if (baselineGenRef.current !== genAtStart) return; // pre-load state - see baselineGen
        const prev = prevExpensesRef.current;
        const curr = expenses;

        // Skip syncing if we are loading initial data. Leave the baseline alone:
        // the load diffs against it to tell offline adds/edits from remote
        // deletes, and copying local state in here made it drop them. The load
        // sets the baseline itself once it has the cloud rows.
        if (!initialLoadDoneRef.current) return;

        // 1. Find deleted expenses
        // Index once: the per-row lookups below were O(n^2) over the whole ledger.
        const currIds = new Set(curr.map(c => String(c.id)));
        const prevById = new Map(prev.map(p => [String(p.id), p]));
        const deleted = prev.filter(p => !currIds.has(String(p.id)));

        // Safety: refuse to mass-delete only when it looks like a catastrophic
        // state reset — almost everything vanishing at once. The old threshold
        // (>3 and >50%) also blocked LEGITIMATE bulk deletes (e.g. clearing a
        // group's expenses), which then resurrected on the next reload. Raised
        // to "nearly all rows gone" so real deletions go through.
        const failedExpenseIds = new Set<string>();
        if (deleted.length > 20 && deleted.length > prev.length * 0.9) {
          console.warn(`Safety: blocked mass-deletion of ${deleted.length}/${prev.length} expenses (looks like a state reset).`);
          // Keep those rows "pending" so we neither delete them in the cloud nor
          // forget them from the baseline (which would resurrect them locally).
          deleted.forEach((e) => { if (e.id != null) failedExpenseIds.add(String(e.id)); });
        } else {
          for (const e of deleted) {
            // Expense ids are permanent client-generated ids now; delete by id.
            // (A never-synced id simply matches no row — a harmless no-op.)
            if (e.id != null) {
              try {
                const { error } = await supabase.from('expenses').delete().eq('id', String(e.id));
                if (error) throw error;
              } catch (delErr) {
                // Non-fatal: one failed delete must not abort the whole batch.
                console.error('Failed to delete expense (will retry):', e.id, delErr);
                failedExpenseIds.add(String(e.id));
              }
            }
          }
        }

        // 2. Find inserted or updated expenses
        let localStateUpdated = false;
        const nextExpenses = [...curr];
        const uploadedAttachments = new Map<string, string[]>();

        for (let i = 0; i < nextExpenses.length; i++) {
          const e = nextExpenses[i];
          // Each row syncs independently: a failure records the id and continues
          // (RISK 2/9), so one bad row can't abort everyone else's sync.
          try {
            if (e.gId === 'STANDALONE') {
              // Moved from a group to Non-Group: remove the cloud row so it doesn't reappear in the old group
              const old = prevById.get(String(e.id));
              if (old && old.gId !== 'STANDALONE') {
                const { error } = await supabase.from('expenses').delete().eq('id', String(e.id));
                if (error) throw error;
              }
              continue;
            }

            // Upload any local data URL attachments to Supabase Storage first
            let attachmentsUpdated = false;
            const updatedAttachments = e.attachments ? [...e.attachments] : [];
            for (let j = 0; j < updatedAttachments.length; j++) {
              if (updatedAttachments[j] && updatedAttachments[j].startsWith('data:')) {
                const publicUrl = await uploadAttachment(updatedAttachments[j]);
                if (publicUrl !== updatedAttachments[j]) {
                  updatedAttachments[j] = publicUrl;
                  attachmentsUpdated = true;
                }
              }
            }

            let updatedExpense = e;
            if (attachmentsUpdated) {
              updatedExpense = { ...e, attachments: updatedAttachments };
              nextExpenses[i] = updatedExpense;
              uploadedAttachments.set(String(e.id), updatedAttachments);
              localStateUpdated = true;
            }

            const old = prevById.get(String(updatedExpense.id));
            if (!old || old.gId === 'STANDALONE') {
              // Insert new expense (also covers a Non-Group expense moved into a group — it has no cloud row yet)
              // If this expense's group hasn't been inserted into the cloud yet, skip
              // for now — inserting the expense first would violate the group_id
              // foreign key. It syncs on the next pass once the group row exists.
              const grpForExpense = groups.find(gr => String(gr.id) === String(updatedExpense.gId));
              if (grpForExpense && grpForExpense.pendingSync) {
                // Keep it out of the baseline, or it counts as synced and the
                // next pass never sends it.
                failedExpenseIds.add(String(updatedExpense.id));
                continue;
              }

              // upsert (not insert) so a duplicate id — e.g. the same recurring
              // occurrence spawned on two devices, or a retried row — updates
              // instead of throwing a PK violation and aborting the batch.
              const insertId = updatedExpense.id != null ? String(updatedExpense.id) : undefined;
              const row = { id: insertId, ...expenseToRow(updatedExpense) };
              let { error } = await supabase
                .from('expenses')
                .upsert(row, { onConflict: 'id' });
              // Until api/add_expense_added_by.sql has run, the column is missing:
              // retry without it so new expenses still sync.
              if (error && String(error.message || '').includes('added_by')) {
                const { added_by: _omit, ...rowWithoutAddedBy } = row as Record<string, unknown>;
                ({ error } = await supabase
                  .from('expenses')
                  .upsert(rowWithoutAddedBy, { onConflict: 'id' }));
              }

              if (error) throw error;
              // No id remap needed — the id we sent is permanent.
            } else {
              // Partial update: send ONLY the fields that actually changed vs the
              // last-synced baseline (RISK 1). Writing the whole row would clobber
              // a field another device edited in the cloud since our baseline —
              // e.g. editing only the title here must not overwrite an amount the
              // other device already changed. Editing the SAME field on both is
              // still last-write-wins (genuinely ambiguous), but different fields
              // no longer destroy each other.
              // Derived from the SAME field-map as load/upsert, so the diff can't
              // silently omit a field.
              const updates = diffExpenseRow(old as Expense, updatedExpense);

              if (Object.keys(updates).length > 0) {
                const { error } = await supabase
                  .from('expenses')
                  .update(updates)
                  .eq('id', String(updatedExpense.id));
                if (error) throw error;
              }
            }
          } catch (rowErr) {
            console.error('Failed to sync expense (will retry next pass):', e.id, rowErr);
            if (e.id != null) failedExpenseIds.add(String(e.id));
          }
        }

        // Advance the last-synced baseline ONLY for rows that synced cleanly.
        // Rows that failed (or a blocked mass-delete) stay OUT of the baseline so
        // they retry next pass and aren't "forgotten" — which would drop a
        // pending edit or resurrect a delete.
        const source = localStateUpdated ? nextExpenses : curr;
        const syncedRows = source.filter((e: any) => !failedExpenseIds.has(String(e.id)));
        // Keep failed DELETES pending too: they're in prev but gone from curr, so
        // re-add their old value so next pass re-attempts the delete.
        const pendingFailedDeletes = prev.filter((p: any) =>
          failedExpenseIds.has(String(p.id)) && !currIds.has(String(p.id))
        );
        const newBaseline = [...syncedRows, ...pendingFailedDeletes];
        // A cloud load replaced the baseline mid-pass: it's fresher than this
        // pass's snapshot, so keep it. Writes this pass made that the load missed
        // are re-sent next pass (upsert by id / field update) - idempotent.
        if (baselineGenRef.current === genAtStart) {
          prevExpensesRef.current = newBaseline;
          localStorage.setItem('fussky_last_synced_expenses', JSON.stringify(newBaseline));
        }
        // Functional update: only patch the uploaded attachment URLs onto the LATEST
        // state, so edits made while this (slow, network-bound) pass ran survive.
        if (localStateUpdated && uploadedAttachments.size > 0) {
          setExpenses((latest) =>
            latest.map((e) => {
              const a = uploadedAttachments.get(String(e.id));
              return a ? { ...e, attachments: a } : e;
            })
          );
        }

        // Trigger load data once queue is fully caught up
        if (!initialLoadDoneRef.current) {
          setLoadTrigger(prev => prev + 1);
        }
      } catch (err) {
        console.error('Failed to sync expenses to cloud (will retry when online):', err);
      }
    };

    if (expenseSyncRunningRef.current) {
      expenseSyncDirtyRef.current = true;
      return;
    }
    expenseSyncRunningRef.current = true;
    syncExpenses().finally(() => {
      expenseSyncRunningRef.current = false;
      if (expenseSyncDirtyRef.current) {
        expenseSyncDirtyRef.current = false;
        setExpenses((prev) => [...prev]);
      }
    });
  }, [expenses, isAuthenticated, hasCloudSession, setExpenses, baselineGen]);

  // Listen for online status to trigger automatic sync queue flush
  useEffect(() => {
    const handleOnline = () => {
      if (import.meta.env.DEV) console.log('Network connection restored. Replaying sync queue and pulling remote changes...');
      // Force trigger state updates to re-run the sync effects (push local edits).
      setGroups((prev) => [...prev]);
      setExpenses((prev) => [...prev]);
      // Also force a PULL. Supabase realtime does not replay events missed while
      // the socket was down, so changes another device made during our offline
      // window would otherwise stay invisible until the next local change or a
      // full reload. Bumping loadTrigger runs the pull-and-field-merge once.
      setLoadTrigger((prev) => prev + 1);
    };

    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('online', handleOnline);
    };
  }, [setGroups, setExpenses, setLoadTrigger]);

  return { syncStatus, isInitialLoadDone };
}
