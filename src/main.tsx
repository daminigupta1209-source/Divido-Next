// Must stay first: moves saved data to the new key names before anything reads it.
import './lib/migrateStorageKeys'
import './lib/migrateHistoryState'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { Capacitor } from '@capacitor/core'
import './index.css'
import App from './App.tsx'
import { ErrorBoundary } from './components/ErrorBoundary'
import { initMonitoring } from './lib/monitoring'
import { initNativeAuthCallback } from './lib/googleSignIn'
import { initNativeInviteLinks } from './lib/inviteDeepLink'

// Crash alerts (no-op until VITE_SENTRY_DSN is set).
initMonitoring();

// Native app: finish Google sign-in when the auth deep link opens the app.
initNativeAuthCallback();

// Native app: shared fussky.com invite links open here (Android App Links).
initNativeInviteLinks();

// Build marker — check the console to confirm which version is actually loaded
// (helps tell a fresh deploy apart from a stale service-worker cache).
if (import.meta.env.DEV) console.log('[Fussky] build 2026-08-20-cache-v3');

// One-time local reset for the permanent-group-id migration. The old model
// stored groups/expenses with temporary float ids that no longer fit the new
// UUID scheme; clear cached local copies once so every device starts clean on
// the fresh-reset cloud. Runs before React reads localStorage, so the app boots
// from an empty, consistent state and re-hydrates from the cloud.
try {
  const SCHEMA_VERSION = 'v2-uuid-gid';
  if (localStorage.getItem('fussky_schema_version') !== SCHEMA_VERSION) {
    [
      'fussky_groups',
      'fussky_expenses',
      'fussky_last_synced_groups',
      'fussky_last_synced_expenses',
      'fussky_backup_groups',
      'fussky_backup_expenses',
      'fussky_gid_map',
    ].forEach((k) => localStorage.removeItem(k));
    localStorage.setItem('fussky_schema_version', SCHEMA_VERSION);
  }
} catch { /* localStorage unavailable — nothing to reset */ }

// A lazily-loaded screen whose file vanished in a new deploy → reload once to
// pick up the current files instead of failing.
window.addEventListener('vite:preloadError', (ev) => {
  // Shared one-time rescue from index.html: clears the stale offline copy
  // (a plain reload could serve it again) and shows "Updating Fussky...".
  const rescue = (window as unknown as { __dvRescue?: () => boolean }).__dvRescue;
  if (rescue && rescue()) { ev.preventDefault(); return; }
  try {
    if (sessionStorage.getItem('fussky_chunk_reloaded')) return;
    sessionStorage.setItem('fussky_chunk_reloaded', '1');
  } catch { /* ignore */ }
  window.location.reload();
});

// Drop any "Updating..." overlay the startup safety net drew.
{
  const rootEl = document.getElementById('root');
  if (rootEl?.getAttribute('data-dv-overlay')) { rootEl.removeAttribute('data-dv-overlay'); rootEl.innerHTML = ''; }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
)

// Register the service worker for offline support + faster loads. Uses
// network-first for pages, so new deploys still reach users promptly.
// Skipped in the Android/iOS app: its files ship inside the app and updates come
// through the store, so the offline cache and "New version" bar don't apply.
if ('serviceWorker' in navigator && !Capacitor.isNativePlatform()) {
  // When a freshly-deployed service worker takes control, DON'T silently reload
  // (that used to wipe whatever the user was typing in a modal). Instead show a
  // small "New version — tap to reload" bar and let them choose when. Skipped on
  // the very first install (no previous controller), where the page is already
  // current and no reload is needed.
  let bannerShown = false;
  const hadController = !!navigator.serviceWorker.controller;

  const showUpdateBanner = () => {
    if (bannerShown || document.getElementById('dv-update-bar')) return;
    bannerShown = true;
    const bar = document.createElement('div');
    bar.id = 'dv-update-bar';
    bar.style.cssText =
      'position:fixed;left:50%;transform:translateX(-50%);bottom:18px;z-index:2147483647;' +
      'background:#0F172A;color:#fff;padding:10px 12px 10px 16px;border-radius:14px;' +
      'box-shadow:0 8px 24px rgba(0,0,0,0.28);display:flex;align-items:center;gap:12px;' +
      "font-family:Nunito,-apple-system,sans-serif;font-size:13px;font-weight:700;max-width:calc(100vw - 32px);";
    const txt = document.createElement('span');
    txt.textContent = 'New version available';
    const btn = document.createElement('button');
    btn.textContent = 'Reload';
    btn.style.cssText =
      'background:#10B981;color:#fff;border:none;border-radius:10px;padding:7px 16px;' +
      'font-weight:800;font-size:13px;cursor:pointer;font-family:inherit;';
    btn.onclick = () => window.location.reload();
    bar.appendChild(txt);
    bar.appendChild(btn);
    document.body.appendChild(bar);
  };

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController) return; // first install — nothing to update
    showUpdateBanner();
  });

  window.addEventListener('load', () => {
    navigator.serviceWorker
      // updateViaCache:'none' forces the browser to fetch sw.js from the network
      // (not its HTTP cache) on every update check. Without it, an installed
      // mobile PWA re-reads a cached sw.js, never notices a new BUILD_ID, and the
      // "New version available" banner never appears — so the phone stays on the
      // old build until a hard reload. This is the fix for mobile update lag.
      .register('/sw.js', { updateViaCache: 'none' })
      .then((reg) => {
        // Check for a new version on load AND repeatedly while the app stays
        // open — a PWA is rarely fully closed, so a once-per-load check would
        // never notice a fresh deploy. Poll on an interval and whenever the app
        // regains focus, so the "New version available" banner actually appears.
        const checkForUpdate = () => { try { reg.update?.(); } catch { /* ignore */ } };
        checkForUpdate();
        // Every 5 min (plus on focus/visibility): gentle on the host even with
        // many phones open.
        setInterval(checkForUpdate, 5 * 60 * 1000);
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') checkForUpdate();
        });
        window.addEventListener('focus', checkForUpdate);

        // Belt-and-suspenders: if a new worker is found and finishes installing
        // while we already have a controller, surface the banner even if the
        // controllerchange event is missed.
        reg.addEventListener('updatefound', () => {
          const installing = reg.installing;
          if (!installing) return;
          installing.addEventListener('statechange', () => {
            if (installing.state === 'installed' && navigator.serviceWorker.controller) {
              showUpdateBanner();
            }
          });
        });
      })
      .catch(() => {
        /* offline support is a progressive enhancement — ignore failures */
      });
  });
}
