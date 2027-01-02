import { apiFetch, esc, notifyStore, setSessionToken, showToast, store } from './api.js';
import { formatFirebaseAuthError, isFirebaseCancellationError, signOutFirebase } from './firebase.js';

let socialAuthInFlight = false;

function setSocialAuthInFlight(active) {
  socialAuthInFlight = Boolean(active);
  try {
    globalThis.__spSocialAuthInFlight = socialAuthInFlight;
  } catch {}
}

export function isSocialAuthInFlight() {
  return socialAuthInFlight;
}

export function formatRemainingDuration(untilIso) {
  if (!untilIso) return null;
  const diffMs = new Date(untilIso).getTime() - Date.now();
  if (diffMs <= 0) return 'Unlocking momentarily — please try again';
  const totalMins = Math.ceil(diffMs / 60000);
  const days = Math.floor(totalMins / (60 * 24));
  const hours = Math.floor((totalMins % (60 * 24)) / 60);
  const mins = totalMins % 60;
  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (mins > 0 && days === 0) parts.push(`${mins}m`);
  return `${parts.join(' ') || '< 1m'} remaining`;
}

export function renderAccountRestrictionBanner(bannerEl, data) {
  if (!bannerEl || !data) return;

  if (data.accountBlocked) {
    const isSuspended = data.status === 'suspended';
    const untilDate = data.blockedUntil
      ? new Date(data.blockedUntil).toLocaleString('en-IN', {
          dateStyle: 'medium',
          timeStyle: 'short',
        })
      : null;
    const remaining = formatRemainingDuration(data.blockedUntil);

    bannerEl.innerHTML = `
      <div class="rounded-xl border border-red-200 dark:border-red-900/80 bg-red-50/95 dark:bg-red-950/35 p-4 space-y-2.5 text-left" role="alert">
        <div class="flex items-center justify-between gap-2">
          <div class="text-xs font-bold uppercase tracking-wider text-red-800 dark:text-red-200">
            Account ${isSuspended ? 'Suspended' : 'Blocked'} by Administrator
          </div>
          <span class="font-mono text-[11px] font-semibold text-red-800 dark:text-red-300">
            ${untilDate ? esc(remaining || 'Timed') : 'Permanent'}
          </span>
        </div>
        <div class="text-xs text-slate-900 dark:text-slate-100 leading-relaxed">
          <div class="text-[11px] font-semibold uppercase tracking-wide text-red-800 dark:text-red-300 mb-0.5">Reason</div>
          <p class="font-medium">${esc(data.blockedReason || 'Policy violation or administrative restriction.')}</p>
        </div>
        <div class="pt-2 border-t border-red-200/80 dark:border-red-900/60 text-[11px] text-red-900 dark:text-red-200 space-y-0.5">
          ${
            untilDate
              ? `<div><strong>Scheduled Unlock:</strong> <span class="font-mono">${esc(untilDate)}</span></div>
                 <div>Your account will unlock automatically once this period ends.</div>`
              : `<div><strong>Duration:</strong> Permanent restriction until reviewed by the administration.</div>`
          }
        </div>
      </div>
    `;
    bannerEl.classList.remove('hidden');
    return;
  }

  if (data.accountDeleted) {
    const deletedDate = data.deletedAt
      ? new Date(data.deletedAt).toLocaleString('en-IN', {
          dateStyle: 'medium',
          timeStyle: 'short',
        })
      : null;

    bannerEl.innerHTML = `
      <div class="rounded-xl border border-red-200 dark:border-red-900/80 bg-red-50/95 dark:bg-red-950/35 p-4 space-y-2.5 text-left" role="alert">
        <div class="text-xs font-bold uppercase tracking-wider text-red-800 dark:text-red-200">
          Account Permanently Deleted
        </div>
        <p class="text-xs text-slate-800 dark:text-slate-200 leading-relaxed">
          This account and all of its stored data have been permanently erased from the database by an administrator.
        </p>
        <div class="text-xs text-slate-900 dark:text-slate-100 leading-relaxed">
          <div class="text-[11px] font-semibold uppercase tracking-wide text-red-800 dark:text-red-300 mb-0.5">Deletion Reason</div>
          <p class="font-medium">${esc(data.deletedReason || 'Administrative removal.')}</p>
        </div>
        <div class="pt-2 border-t border-red-200/80 dark:border-red-900/60 flex flex-wrap items-center justify-between gap-2 text-[11px] text-red-900 dark:text-red-200">
          <span>${deletedDate ? `Deleted on <span class="font-mono">${esc(deletedDate)}</span>` : 'Removed from database'}</span>
          <a href="#/signup" class="font-semibold text-[#0F2547] dark:text-sky-300 underline">Create New Account →</a>
        </div>
      </div>
    `;
    bannerEl.classList.remove('hidden');
  }
}

export function consumePostLoginRedirect(fallbackHash) {
  try {
    const target = sessionStorage.getItem('sp_post_login_redirect');
    if (target) {
      sessionStorage.removeItem('sp_post_login_redirect');
      if (target.startsWith('#/')) return target;
    }
  } catch {}
  return fallbackHash;
}

export const SOCIAL_PROVIDER_ICONS = {
  google: `<svg class="w-[18px] h-[18px] shrink-0" viewBox="0 0 24 24" aria-hidden="true">
    <path fill="#4285F4" d="M23.745 12.27c0-.79-.07-1.54-.19-2.27h-11.3v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z"/>
    <path fill="#34A853" d="M12.255 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96h-3.98v3.09C3.515 21.3 7.565 24 12.255 24z"/>
    <path fill="#FBBC05" d="M5.525 14.29c-.25-.72-.38-1.49-.38-2.29s.14-1.57.38-2.29V6.62h-3.98a11.86 11.86 0 000 10.76l3.98-3.09z"/>
    <path fill="#EA4335" d="M12.255 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C18.205 1.19 15.495 0 12.255 0c-4.69 0-8.74 2.7-10.71 6.62l3.98 3.09c.95-2.85 3.6-4.96 6.73-4.96z"/>
  </svg>`,
  facebook: `<svg class="w-[18px] h-[18px] shrink-0" viewBox="0 0 24 24" aria-hidden="true">
    <path fill="#1877F2" d="M24 12.073C24 5.405 18.627 0 12 0S0 5.405 0 12.073C0 18.1 4.388 23.094 10.125 24v-8.437H7.078v-3.49h3.047V9.41c0-3.025 1.792-4.697 4.533-4.697 1.312 0 2.686.236 2.686.236v2.97h-1.514c-1.491 0-1.956.93-1.956 1.886v2.268h3.328l-.532 3.49h-2.796V24C19.612 23.094 24 18.1 24 12.073z"/>
  </svg>`,
  twitter: `<svg class="w-[18px] h-[18px] shrink-0" viewBox="0 0 24 24" aria-hidden="true">
    <path fill="#1DA1F2" d="M23.953 4.57a10 10 0 01-2.825.775 4.958 4.958 0 002.163-2.723c-.951.555-2.005.959-3.127 1.184a4.92 4.92 0 00-8.384 4.482C7.69 8.095 4.067 6.13 1.64 3.162a4.822 4.822 0 00-.666 2.475c0 1.71.87 3.213 2.188 4.096a4.904 4.904 0 01-2.228-.616v.06a4.923 4.923 0 003.946 4.827 4.996 4.996 0 01-2.212.085 4.936 4.936 0 004.604 3.417 9.867 9.867 0 01-6.102 2.105c-.39 0-.779-.023-1.17-.067a13.995 13.995 0 007.557 2.209c9.053 0 13.998-7.496 13.998-13.985 0-.21 0-.42-.015-.63A9.935 9.935 0 0024 4.59z"/>
  </svg>`,
};

export async function handleFirebaseSocialAuth({
  providerFn,
  providerLabel,
  buttonEl,
  allButtons = [],
  restrictionBanner = null,
  showStatus = null,
}) {
  if (!buttonEl || buttonEl.disabled || socialAuthInFlight) return;
  setSocialAuthInFlight(true);
  const originalHtml = buttonEl.innerHTML;
  const group = allButtons.filter(Boolean);
  let redirected = false;

  const restoreButtons = () => {
    setSocialAuthInFlight(false);
    buttonEl.removeAttribute('aria-busy');
    buttonEl.innerHTML = originalHtml;
    group.forEach((btn) => {
      btn.disabled = false;
    });
  };

  group.forEach((btn) => {
    btn.disabled = true;
  });
  buttonEl.setAttribute('aria-busy', 'true');
  buttonEl.innerHTML = `<span class="inline-block w-4 h-4 rounded-full border-2 border-current border-t-transparent animate-spin shrink-0" aria-hidden="true"></span><span>Connecting to ${esc(providerLabel)}...</span>`;
  restrictionBanner?.classList.add('hidden');

  try {
    const authRes = await providerFn();
    if (authRes?.redirected) {
      redirected = true;
      buttonEl.innerHTML = `<span class="inline-block w-4 h-4 rounded-full border-2 border-current border-t-transparent animate-spin shrink-0" aria-hidden="true"></span><span>Redirecting to ${esc(providerLabel)}...</span>`;
      // Safety reset in case the browser blocks or cancels the redirect navigation.
      setTimeout(() => {
        if (socialAuthInFlight) restoreButtons();
      }, 15_000);
      return;
    }
    const idToken = authRes?.idToken;
    if (!idToken) {
      throw new Error(`${providerLabel} did not return a valid sign-in token. Please try again.`);
    }
    setSessionToken(null);
    const res = await apiFetch('/api/auth/firebase-sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${idToken}` },
    });
    if (!res?.user) {
      throw new Error(`Unable to load your ScholarPress account after ${providerLabel} sign-in. Please try again.`);
    }
    store.user = res.user;
    notifyStore();
    showToast(`Signed in as ${res.user.name}.`, 'success');
    const needsProfileSetup = !res.user.username || !res.user.profile?.profileCompleted;
    if (needsProfileSetup && !res.user.isSuperAdmin) {
      window.location.hash = '#/complete-profile';
      return;
    }
    const defaultDest = res.user.role === 'admin' ? '#/admin' : '#/dashboard';
    window.location.hash = consumePostLoginRedirect(defaultDest);
  } catch (err) {
    if (err?.data?.accountBlocked || err?.data?.accountDeleted) {
      await signOutFirebase();
      renderAccountRestrictionBanner(restrictionBanner, err.data);
      showToast(err.message || `${providerLabel} sign-in blocked.`, 'error');
    } else if (isFirebaseCancellationError(err)) {
      const msg = formatFirebaseAuthError(err, providerLabel);
      showStatus?.('info', msg);
      showToast(msg, 'info');
    } else {
      if (err?.status === 401) {
        await signOutFirebase();
      }
      const friendlyMsg = formatFirebaseAuthError(err, providerLabel);
      showStatus?.('error', friendlyMsg);
      showToast(friendlyMsg, 'error');
    }
  } finally {
    if (!redirected) {
      restoreButtons();
    }
  }
}
