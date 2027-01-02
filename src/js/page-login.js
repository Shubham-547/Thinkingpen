import { apiFetch, esc, notifyStore, refreshCurrentUser, setSessionToken, showToast, store } from './api.js';
import { signInWithFacebook, signInWithGoogle, signInWithTwitter } from './firebase.js';
import {
  consumePostLoginRedirect,
  handleFirebaseSocialAuth,
  renderAccountRestrictionBanner,
  SOCIAL_PROVIDER_ICONS,
} from './auth-shared.js';

const EYE_OPEN_SVG =
  '<svg class="w-[18px] h-[18px]" fill="none" stroke="currentColor" stroke-width="1.9" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M2.036 12.322a1.012 1.012 0 010-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.963-7.178z"/><path stroke-linecap="round" stroke-linejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"/></svg>';

const EYE_CLOSED_SVG =
  '<svg class="w-[18px] h-[18px]" fill="none" stroke="currentColor" stroke-width="1.9" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M3.98 8.223A10.477 10.477 0 001.934 12C3.226 16.338 7.244 19.5 12 19.5c.993 0 1.953-.138 2.863-.395M6.228 6.228A10.45 10.45 0 0112 4.5c4.756 0 8.773 3.162 10.065 7.498a10.523 10.523 0 01-4.293 5.774M6.228 6.228L3 3m3.228 3.228l3.65 3.65m7.894 7.894L21 21m-3.228-3.228l-3.65-3.65m0 0a3 3 0 10-4.243-4.243m4.242 4.242L9.88 9.88"/></svg>';

export function renderVerifyEmailPage(container) {
  const qs = window.location.hash.includes('?')
    ? new URLSearchParams(window.location.hash.split('?')[1])
    : new URLSearchParams();
  const prefillToken = qs.get('token') || '';

  container.innerHTML = `
    <section aria-labelledby="verify-email-heading" class="w-full max-w-md mx-auto px-4 py-8 sm:py-16">
      <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-700 rounded-xl p-5 sm:p-8 shadow-sm">
        <h1 id="verify-email-heading" class="font-display text-2xl font-semibold text-slate-900 dark:text-white mb-2">Verify Email Address</h1>
        <p class="text-sm text-slate-700 dark:text-slate-300 mb-6">Confirm your email verification token below to mark your account verified.</p>
        <form id="verify-form" class="space-y-4">
          <div>
            <label for="verify-token-input" class="block text-xs font-semibold text-slate-800 dark:text-slate-200 mb-1.5">Verification Token</label>
            <input id="verify-token-input" name="token" value="${esc(prefillToken)}" required class="w-full min-h-[44px] px-3.5 py-2.5 text-sm font-mono rounded-lg border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-[#0B1120] text-slate-900 dark:text-slate-100 placeholder:text-slate-600 dark:placeholder:text-slate-400" />
          </div>
          <button type="submit" class="w-full min-h-[44px] py-2.5 px-4 text-sm font-semibold rounded-lg bg-[#0F2547] hover:bg-[#1B3B6F] dark:bg-sky-400 dark:hover:bg-sky-300 text-white dark:text-slate-950 transition-colors">Verify Email</button>
        </form>
      </div>
    </section>
  `;

  document.getElementById('verify-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const token = new FormData(e.target).get('token');
    try {
      const res = await apiFetch('/api/auth/verify-email', { method: 'POST', body: { token } });
      showToast(res.message, 'success');
      await refreshCurrentUser();
      window.location.hash = '#/dashboard';
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

export function renderLoginPage(container) {
  container.innerHTML = `
    <section aria-labelledby="login-page-heading" class="w-full max-w-md mx-auto px-4 py-8 sm:py-12">
      <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-700 rounded-xl p-5 sm:p-8 shadow-sm">
        <h1 id="login-page-heading" class="font-display text-2xl font-semibold text-slate-900 dark:text-white mb-1.5">
          Sign in to ScholarPress
        </h1>
        <p class="text-sm text-slate-700 dark:text-slate-300 mb-6">
          Access your library, profile, creator studio, and payouts.
        </p>

        <div id="auth-restriction-banner" class="hidden mb-5"></div>
        <div id="auth-login-status" class="hidden mb-5" role="alert" aria-live="polite"></div>

        <!-- Social Sign-In Buttons (Firebase Auth) -->
        <div class="space-y-2.5 mb-5" role="group" aria-label="Quick sign-in options">
          <button type="button" id="google-signin-btn" class="w-full min-h-[44px] py-2.5 px-4 text-sm font-semibold rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-[#0B1120] hover:bg-slate-50 dark:hover:bg-slate-900 disabled:opacity-60 disabled:cursor-not-allowed text-slate-900 dark:text-white flex items-center justify-center gap-2.5 transition-colors whitespace-nowrap">
            ${SOCIAL_PROVIDER_ICONS.google}
            <span>Continue with Google</span>
          </button>
          <button type="button" id="facebook-signin-btn" class="w-full min-h-[44px] py-2.5 px-4 text-sm font-semibold rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-[#0B1120] hover:bg-slate-50 dark:hover:bg-slate-900 disabled:opacity-60 disabled:cursor-not-allowed text-slate-900 dark:text-white flex items-center justify-center gap-2.5 transition-colors whitespace-nowrap">
            ${SOCIAL_PROVIDER_ICONS.facebook}
            <span>Continue with Facebook</span>
          </button>
          <button type="button" id="twitter-signin-btn" class="w-full min-h-[44px] py-2.5 px-4 text-sm font-semibold rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-[#0B1120] hover:bg-slate-50 dark:hover:bg-slate-900 disabled:opacity-60 disabled:cursor-not-allowed text-slate-900 dark:text-white flex items-center justify-center gap-2.5 transition-colors whitespace-nowrap">
            ${SOCIAL_PROVIDER_ICONS.twitter}
            <span>Continue with Twitter</span>
          </button>
        </div>

        <div class="relative my-5" aria-hidden="true">
          <div class="absolute inset-0 flex items-center"><div class="w-full border-t border-slate-200 dark:border-slate-700"></div></div>
          <div class="relative flex justify-center text-xs"><span class="px-3 bg-white dark:bg-[#111A2E] text-slate-700 dark:text-slate-300 font-medium">or continue with email</span></div>
        </div>

        <form id="auth-email-form" class="space-y-4" novalidate>
          <div>
            <label for="login-identifier" class="block text-xs font-semibold text-slate-800 dark:text-slate-200 mb-1.5">Email Address or Unique ID</label>
            <input
              id="login-identifier"
              name="email"
              type="text"
              inputmode="email"
              autocapitalize="none"
              spellcheck="false"
              required
              value=""
              placeholder="you@university.edu"
              autocomplete="username"
              aria-describedby="login-identifier-error"
              aria-invalid="false"
              class="w-full min-h-[44px] px-3.5 py-2.5 text-sm rounded-lg border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-[#0B1120] text-slate-900 dark:text-slate-100 placeholder:text-slate-600 dark:placeholder:text-slate-400"
            />
            <p id="login-identifier-error" class="hidden mt-1 text-xs font-medium text-red-700 dark:text-red-300" role="alert"></p>
          </div>
          <div>
            <div class="flex items-center justify-between gap-2 mb-1.5">
              <label for="login-password" class="text-xs font-semibold text-slate-800 dark:text-slate-200">Password</label>
              <a href="#/forgot-password" class="inline-flex items-center min-h-[24px] text-xs font-semibold text-[#1B3B6F] dark:text-sky-300 hover:underline rounded">Forgot password?</a>
            </div>
            <div class="relative">
              <input
                id="login-password"
                name="password"
                type="password"
                required
                value=""
                placeholder="Enter your password"
                autocomplete="current-password"
                aria-describedby="login-password-error"
                aria-invalid="false"
                class="w-full min-h-[44px] pl-3.5 pr-12 py-2.5 text-sm rounded-lg border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-[#0B1120] text-slate-900 dark:text-slate-100 placeholder:text-slate-600 dark:placeholder:text-slate-400"
              />
              <button
                type="button"
                id="login-toggle-password"
                aria-label="Show password"
                aria-pressed="false"
                aria-controls="login-password"
                class="absolute right-1.5 top-1/2 -translate-y-1/2 min-w-[38px] min-h-[38px] flex items-center justify-center rounded-md text-slate-700 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800 transition-colors"
              >
                ${EYE_OPEN_SVG}
              </button>
            </div>
            <p id="login-password-error" class="hidden mt-1 text-xs font-medium text-red-700 dark:text-red-300" role="alert"></p>
          </div>
          <button
            type="submit"
            id="login-submit-btn"
            class="w-full min-h-[44px] py-2.5 px-4 text-sm font-semibold rounded-lg bg-[#0F2547] hover:bg-[#1B3B6F] dark:bg-sky-400 dark:hover:bg-sky-300 text-white dark:text-slate-950 transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
          >
            Sign In
          </button>
        </form>

        <p class="text-xs text-slate-700 dark:text-slate-300 mt-6 text-center">
          New to ScholarPress? <a href="#/signup" class="font-semibold text-[#1B3B6F] dark:text-sky-300 hover:underline">Create an account</a>
        </p>
      </div>
    </section>
  `;

  const restrictionBanner = document.getElementById('auth-restriction-banner');
  const loginStatusBox = document.getElementById('auth-login-status');
  const identifierInput = document.getElementById('login-identifier');
  const identifierErrEl = document.getElementById('login-identifier-error');
  const passwordInput = document.getElementById('login-password');
  const passwordErrEl = document.getElementById('login-password-error');
  const togglePwdBtn = document.getElementById('login-toggle-password');
  const submitBtn = document.getElementById('login-submit-btn');

  const showLoginStatus = (tone, message) => {
    if (!loginStatusBox) return;
    const toneClasses =
      tone === 'success'
        ? 'bg-sky-50 dark:bg-sky-950/40 border-sky-200 dark:border-sky-800 text-sky-900 dark:text-sky-200'
        : tone === 'info'
          ? 'bg-slate-50 dark:bg-slate-900/60 border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200'
          : 'bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-900/70 text-red-800 dark:text-red-200';
    loginStatusBox.className = `mb-5 rounded-xl px-4 py-3 text-[13px] leading-relaxed border ${toneClasses}`;
    loginStatusBox.textContent = message;
  };

  const setFieldError = (inputEl, errEl, message) => {
    if (!inputEl || !errEl) return;
    if (message) {
      inputEl.setAttribute('aria-invalid', 'true');
      inputEl.classList.add('border-red-500', 'dark:border-red-400');
      errEl.textContent = message;
      errEl.classList.remove('hidden');
    } else {
      inputEl.setAttribute('aria-invalid', 'false');
      inputEl.classList.remove('border-red-500', 'dark:border-red-400');
      errEl.textContent = '';
      errEl.classList.add('hidden');
    }
  };

  identifierInput?.addEventListener('input', () => setFieldError(identifierInput, identifierErrEl, ''));
  passwordInput?.addEventListener('input', () => setFieldError(passwordInput, passwordErrEl, ''));

  togglePwdBtn?.addEventListener('click', () => {
    if (!passwordInput) return;
    const nextVisible = passwordInput.type === 'password';
    passwordInput.type = nextVisible ? 'text' : 'password';
    togglePwdBtn.setAttribute('aria-pressed', String(nextVisible));
    togglePwdBtn.setAttribute('aria-label', nextVisible ? 'Hide password' : 'Show password');
    togglePwdBtn.innerHTML = nextVisible ? EYE_CLOSED_SVG : EYE_OPEN_SVG;
  });

  if (restrictionBanner) {
    try {
      const savedNotice = sessionStorage.getItem('sp_last_block_notice');
      if (savedNotice) {
        sessionStorage.removeItem('sp_last_block_notice');
        renderAccountRestrictionBanner(restrictionBanner, JSON.parse(savedNotice));
      }
    } catch {}
  }

  const loginGoogleBtn = document.getElementById('google-signin-btn');
  const loginFacebookBtn = document.getElementById('facebook-signin-btn');
  const loginTwitterBtn = document.getElementById('twitter-signin-btn');
  const loginSocialBtns = [loginGoogleBtn, loginFacebookBtn, loginTwitterBtn];

  loginGoogleBtn?.addEventListener('click', () => {
    loginStatusBox?.classList.add('hidden');
    handleFirebaseSocialAuth({
      providerFn: signInWithGoogle,
      providerLabel: 'Google',
      buttonEl: loginGoogleBtn,
      allButtons: loginSocialBtns,
      restrictionBanner,
      showStatus: showLoginStatus,
    });
  });
  loginFacebookBtn?.addEventListener('click', () => {
    loginStatusBox?.classList.add('hidden');
    handleFirebaseSocialAuth({
      providerFn: signInWithFacebook,
      providerLabel: 'Facebook',
      buttonEl: loginFacebookBtn,
      allButtons: loginSocialBtns,
      restrictionBanner,
      showStatus: showLoginStatus,
    });
  });
  loginTwitterBtn?.addEventListener('click', () => {
    loginStatusBox?.classList.add('hidden');
    handleFirebaseSocialAuth({
      providerFn: signInWithTwitter,
      providerLabel: 'Twitter',
      buttonEl: loginTwitterBtn,
      allButtons: loginSocialBtns,
      restrictionBanner,
      showStatus: showLoginStatus,
    });
  });

  document.getElementById('auth-email-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    restrictionBanner?.classList.add('hidden');
    loginStatusBox?.classList.add('hidden');

    const identifier = String(identifierInput?.value || '').trim();
    const password = String(passwordInput?.value || '');

    let hasClientError = false;
    if (!identifier) {
      setFieldError(identifierInput, identifierErrEl, 'Please enter your email address or Unique ID.');
      hasClientError = true;
    } else {
      setFieldError(identifierInput, identifierErrEl, '');
    }
    if (!password) {
      setFieldError(passwordInput, passwordErrEl, 'Please enter your password.');
      hasClientError = true;
    } else {
      setFieldError(passwordInput, passwordErrEl, '');
    }
    if (hasClientError) {
      if (!identifier) identifierInput?.focus();
      else passwordInput?.focus();
      return;
    }

    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = 'Signing In...';
    }

    try {
      const res = await apiFetch('/api/auth/login', {
        method: 'POST',
        body: { identifier, email: identifier, password },
      });
      setSessionToken(res.token);
      store.user = res.user;
      notifyStore();
      showToast(`Welcome back, ${res.user.name}.`, 'success');

      const redirectTarget = consumePostLoginRedirect(null);
      if (redirectTarget) {
        window.location.hash = redirectTarget;
      } else {
        try {
          sessionStorage.setItem('sp_scroll_to_profile_identity', '1');
        } catch {}
        window.location.hash = '#/dashboard/settings';
      }
    } catch (err) {
      if (err?.data?.accountBlocked || err?.data?.accountDeleted) {
        renderAccountRestrictionBanner(restrictionBanner, err.data);
      } else {
        showLoginStatus('error', err.message || 'Sign-in failed. Please check your credentials.');
      }
      showToast(err.message || 'Sign-in failed.', 'error');
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Sign In';
      }
    }
  });
}
