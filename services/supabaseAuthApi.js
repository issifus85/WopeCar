import { Platform } from 'react-native';
import { FLEET_OFFICER_ENABLED } from '../constants/fleetOfficer';
import * as Linking from 'expo-linking';
import * as WebBrowser from 'expo-web-browser';
import * as AppleAuthentication from 'expo-apple-authentication';
import Constants from 'expo-constants';
import { createClient } from '@supabase/supabase-js';
import supabase, { SUPABASE_URL, SUPABASE_ANON_KEY } from './supabase';

/**
 * Native builds - even an installed Development-Client build connected to a
 * live Metro server, not just Expo Go - must always redirect auth emails to
 * the app's OWN custom scheme (wopecar://...), never wherever
 * Linking.createURL() happens to resolve at that moment. createURL() is
 * dev-server-aware by design (useful for Expo's own hot-reload deep
 * linking), which is exactly wrong here: these links can be opened days
 * later, on a device nowhere near a dev server. Confirmed live - a real
 * tester on a real installed dev-client APK got redirected to
 * http://localhost:8081 (the developer's own machine, unreachable to
 * anyone else) when requesting a password reset. Web keeps using
 * createURL() since there's no custom scheme to fall back to there.
 */
function getAuthRedirectUrl(path) {
  if (Platform.OS === 'web') return Linking.createURL(path);
  const scheme = Constants.expoConfig?.scheme || 'wopecar';
  return `${scheme}://${path}`;
}

// Mirrors services/authApi.js's exact function signatures so
// contexts/AuthContext.js needs (almost) zero changes - see that file for
// the Laravel-backed original this replaces. Full field parity with its
// normalizeUser(), backed by the extended public.users schema (see
// supabase/migrations/0005_extend_users_profile.sql) - nothing here is
// silently dropped to a smaller shape.

/**
 * Same rough intent as Laravel's computed profile_completion percentage -
 * not a stored column (would go stale the moment any of these fields
 * change without also recomputing it), so it's derived here instead, from
 * the same kind of "how much of your profile is actually filled in" signal.
 */
function computeProfileCompletion(profile) {
  const fields = [
    profile.first_name, profile.last_name, profile.phone, profile.avatar_url,
    profile.address, profile.city, profile.country,
    profile.driver_license_number, profile.driver_license_expiry,
    profile.preferred_pickup_location,
  ];
  return Math.round((fields.filter(Boolean).length / fields.length) * 100);
}

// Laravel never exposes the raw driver_license_number to the client, only
// a masked accessor - matched here even though (see the migration's
// security note) the column itself isn't encrypted at rest yet, so at
// least the plaintext number never round-trips back out to the UI. Also
// reused for national_id_number (0068_national_id.sql), same gap and same
// mitigation.
function maskIdNumber(number) {
  if (!number) return null;
  const digits = String(number);
  if (digits.length <= 4) return digits;
  return `${'•'.repeat(digits.length - 4)}${digits.slice(-4)}`;
}

function normalizeUser(profile) {
  if (!profile) return null;

  return {
    id: profile.id,
    firstName: profile.first_name ?? '',
    lastName: profile.last_name ?? '',
    nickname: profile.nickname ?? '',
    name: profile.full_name ?? '',
    avatar: profile.avatar_url ?? null,
    email: profile.email,
    emailVerified: !!profile.email_verified_at,
    phone: profile.phone ?? '',
    phoneVerified: !!profile.phone_verified_at,
    birthday: profile.birthday ?? null,
    address: profile.address ?? '',
    address2: profile.address2 ?? '',
    city: profile.city ?? '',
    state: profile.state ?? '',
    country: profile.country ?? '',
    zipCode: profile.zip_code ?? '',
    driverLicenseNumberMasked: maskIdNumber(profile.driver_license_number),
    driverLicenseExpiry: profile.driver_license_expiry ?? null,
    driverLicenseCountry: profile.driver_license_country ?? '',
    licenseVerificationStatus: profile.license_verification_status ?? 'pending',
    nationalIdType: profile.national_id_type ?? null,
    nationalIdNumberMasked: maskIdNumber(profile.national_id_number),
    nationalIdExpiry: profile.national_id_expiry ?? null,
    nationalIdStatus: profile.national_id_status ?? 'pending',
    nationalIdRejectionReason: profile.national_id_rejection_reason ?? null,
    // Unlike the ID *number* above, the name on the document is deliberately
    // NOT masked: the whole point is to show it next to the profile name so
    // the renter can see for themselves whether the two agree.
    idDocumentName: profile.id_document_name ?? '',
    idNameConfirmedAt: profile.id_name_confirmed_at ?? null,
    preferredPickupLocation: profile.preferred_pickup_location ?? '',
    emergencyContactName: profile.emergency_contact_name ?? '',
    emergencyContactPhone: profile.emergency_contact_phone ?? '',
    referralCode: profile.referral_code ?? null,
    profileCompletion: computeProfileCompletion(profile),
    memberSince: profile.created_at ?? null,
    isSupport: !!profile.is_support,
    // Additive, not a Laravel field - Supabase-native (Vendor Mode / RLS's
    // is_admin() checks), kept alongside everything above rather than
    // instead of it.
    role: profile.role,
  };
}

/**
 * POST-equivalent of Laravel's /api/auth/register. The public.users row is
 * provisioned by the handle_new_auth_user() trigger (see
 * supabase/migrations/0006_update_signup_trigger.sql), which reads
 * full_name/phone/role straight out of the signup metadata below - nothing
 * here inserts or updates that row directly.
 */
export async function register({ name, firstName, lastName, email, password, phone, role, termsAcceptedAt }) {
  // Same getAuthRedirectUrl() pattern as requestPasswordReset()'s
  // reset-password-callback below - without an explicit emailRedirectTo,
  // Supabase falls back to the project's dashboard-configured Site URL
  // (often an unrelated placeholder), which is what was landing real users
  // on a blank browser page after confirming. This makes the confirmation
  // link redirect straight back into the app instead: app/_layout.js's
  // email-confirmed handling (mirroring its existing reset-password-callback
  // handling) picks it up on both web and native.
  const emailRedirectTo = getAuthRedirectUrl('email-confirmed');
  // termsAcceptedAt (Apple 1.2.0 - a real audit trail, not just a client-
  // side gate) is read straight off signup metadata by the new-user trigger
  // (handle_new_auth_user(), see supabase/migrations/
  // add_blocked_vendors_and_terms_acceptance.sql) into public.users -
  // app/login.js's signup form is the only caller that sets it, since it's
  // the only screen that shows the checkbox this records.
  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    // first_name/last_name are read by handle_new_auth_user() (migration
    // 0185) into public.users alongside full_name. They are optional on
    // purpose: OAuth signups never reach this function, and the trigger
    // falls back to splitting full_name so a Google/Apple account is not
    // left with empty structured names.
    options: {
      data: { full_name: name, first_name: firstName, last_name: lastName, phone, role, terms_accepted_at: termsAcceptedAt },
      emailRedirectTo,
    },
  });
  if (error) throw error;

  // With email confirmation on, Supabase answers a sign-up for an email that
  // already has an account with a fake success (no session, no email sent)
  // so it doesn't reveal which emails exist. The only tell is an empty
  // identities list. Without this check the app said "check your email" and
  // nothing ever arrived - which is exactly what a website guest (whose
  // account was created at guest checkout, with no password) hits when they
  // later try to "sign up" in the app with their booking email. Same check
  // as Wopecar-website's AuthContext signUp (PR #1).
  if (data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
    const existsError = new Error(
      'This email already has a WopeCar account. Sign in, or tap "Forgot password?" to set a new password. If you booked on wopecar.com as a guest, your bookings are already in this account.'
    );
    existsError.code = 'account_exists';
    throw existsError;
  }

  if (!data.session) {
    // Email confirmation is required by this project's Auth settings - the
    // account was created but there is no real session to log the caller
    // into. Throwing (rather than faking a normalized user, which used to
    // make the UI show a signed-in profile that vanished on the next
    // reload/getCurrentUser() check, since no session actually exists) keeps
    // AuthContext's user state truthful.
    throw new Error('Account created! Please check your email to confirm your account, then sign in.');
  }

  return getCurrentUser();
}

/**
 * POST-equivalent of /api/auth/login.
 */
export async function login({ email, password }) {
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) throw error;
  return getCurrentUser();
}

// web: window.open must happen synchronously, before any await - opening
// it after the signInWithOAuth() call below gets silently popup-blocked
// (same constraint services/paystackCheckout.js already documents for the
// Paystack flow). native: expo-web-browser has no such restriction.
function waitForWebPopupRedirect(popup, redirectPrefix) {
  return new Promise((resolve, reject) => {
    const interval = setInterval(() => {
      if (popup.closed) {
        clearInterval(interval);
        reject(new Error('Sign-in was cancelled.'));
        return;
      }
      let currentUrl;
      try {
        currentUrl = popup.location.href;
      } catch {
        return; // Still on the provider's origin - expected, keep polling.
      }
      if (currentUrl.startsWith(redirectPrefix)) {
        clearInterval(interval);
        popup.close();
        resolve(currentUrl);
      }
    }, 500);
  });
}

// Supabase's redirect normally carries the session in the URL FRAGMENT
// (#access_token=...), not query params - but falls back to checking the
// query string too, same as parseAuthErrorFromUrl below already does and
// for the same reason: this link doesn't go straight from Supabase to the
// app, it goes through an HTTP redirect (the /verify endpoint) that the
// user's email app/browser then has to hand off to the wopecar:// scheme.
// A fragment surviving that hand-off intact isn't guaranteed on every
// Android browser/WebView - some have been known to fold it into the query
// instead, or drop the leading '#' during Intent construction. Checking
// both costs nothing on the normal path (the fragment is still tried
// first) and directly hedges against that failure mode.
export function parseTokensFromUrl(url) {
  const hashIndex = url.indexOf('#');
  const queryIndex = url.indexOf('?');
  const hashParams = hashIndex !== -1 ? new URLSearchParams(url.slice(hashIndex + 1)) : null;
  const queryParams = queryIndex !== -1 ? new URLSearchParams(url.slice(queryIndex + 1, hashIndex === -1 ? undefined : hashIndex)) : null;
  return {
    access_token: hashParams?.get('access_token') || queryParams?.get('access_token') || null,
    refresh_token: hashParams?.get('refresh_token') || queryParams?.get('refresh_token') || null,
  };
}

// Same fragment convention as parseTokensFromUrl, for the other thing that
// can land there instead of a token: a link Supabase considers already
// used/expired (most commonly an email security scanner pre-fetching the
// confirmation link before the real user clicks it - see app/email-
// confirmed.js). Falls back to checking the query string too, since exactly
// which one Supabase uses isn't pinned down the same way the success case
// is documented.
export function parseAuthErrorFromUrl(url) {
  const hashIndex = url.indexOf('#');
  const queryIndex = url.indexOf('?');
  const fromHash = hashIndex !== -1 ? new URLSearchParams(url.slice(hashIndex + 1)).get('error_description') : null;
  const fromQuery = queryIndex !== -1 ? new URLSearchParams(url.slice(queryIndex + 1, hashIndex === -1 ? undefined : hashIndex)).get('error_description') : null;
  const description = fromHash || fromQuery;
  return description ? description.replace(/\+/g, ' ') : null;
}

async function performOAuthFlow(provider) {
  const redirectTo = getAuthRedirectUrl('social-callback');

  let webPopup = null;
  if (Platform.OS === 'web') {
    webPopup = window.open('about:blank', '_blank', 'width=500,height=650');
    if (!webPopup) {
      throw new Error('Popup was blocked. Please allow popups for this site.');
    }
  }

  // skipBrowserRedirect: true - without it, the client tries a
  // window.location redirect, which makes no sense in React Native and
  // isn't what we want on web either (we're driving our own popup/browser
  // session instead).
  const { data, error } = await supabase.auth.signInWithOAuth({
    provider,
    options: { redirectTo, skipBrowserRedirect: true },
  });
  if (error) {
    webPopup?.close();
    throw error;
  }

  let resultUrl;
  if (Platform.OS === 'web') {
    webPopup.location.href = data.url;
    resultUrl = await waitForWebPopupRedirect(webPopup, redirectTo);
  } else {
    const result = await WebBrowser.openAuthSessionAsync(data.url, redirectTo);
    if (result.type !== 'success') {
      throw new Error('Sign-in was cancelled.');
    }
    resultUrl = result.url;
  }

  const { access_token, refresh_token } = parseTokensFromUrl(resultUrl);
  if (!access_token || !refresh_token) {
    throw new Error('Sign-in did not return a valid session.');
  }

  const { error: sessionError } = await supabase.auth.setSession({ access_token, refresh_token });
  if (sessionError) throw sessionError;

  return getCurrentUser();
}

export const loginWithGoogle = () => performOAuthFlow('google');
export const loginWithFacebook = () => performOAuthFlow('facebook');

/**
 * Apple 4.8 requires an equivalent, privacy-preserving login option
 * alongside Google - Sign in with Apple is Apple's own named example of one.
 * Deliberately NOT performOAuthFlow('apple') (the web OAuth path Google/
 * Facebook use): that needs a Services ID + Team ID + Key ID + a .p8 secret
 * that Apple requires rotating every 6 months. The native flow below only
 * needs this app's bundle id registered as a Client ID in Supabase's Apple
 * provider config - no secret to rotate - and is Apple's own recommended
 * approach for a native app anyway.
 */
export async function loginWithApple() {
  let credential;
  try {
    credential = await AppleAuthentication.signInAsync({
      requestedScopes: [
        AppleAuthentication.AppleAuthenticationScope.FULL_NAME,
        AppleAuthentication.AppleAuthenticationScope.EMAIL,
      ],
    });
  } catch (e) {
    if (e.code === 'ERR_REQUEST_CANCELED') {
      throw new Error('Sign-in was cancelled.');
    }
    throw e;
  }

  if (!credential.identityToken) {
    throw new Error('Apple did not return an identity token.');
  }

  const { error } = await supabase.auth.signInWithIdToken({
    provider: 'apple',
    token: credential.identityToken,
  });
  if (error) throw error;

  // Hand Apple's one-time authorization code to the server so it can keep the refresh token and revoke it if this
  // account is ever deleted (App Store 5.1.1(v)). Fire-and-forget: sign-in must never wait on or fail because of it.
  if (credential.authorizationCode) {
    supabase.functions.invoke('apple-store-token', { body: { authorizationCode: credential.authorizationCode } }).catch(() => {});
  }

  // Apple hands back the user's name only on the FIRST authorization ever
  // granted to this app - never in the identity token itself, and
  // signInWithIdToken (unlike signUp()) has no field for extra signup
  // metadata, so the new-user trigger that reads raw_user_meta_data->>
  // 'full_name' (see supabase/migrations/0006_update_signup_trigger.sql)
  // can't pick it up the way Google/Facebook's OAuth profile data does.
  // Backfill it directly, once, and only if the profile doesn't already
  // have a name from somewhere else.
  const { givenName, familyName } = credential.fullName ?? {};
  const appleName = [givenName, familyName].filter(Boolean).join(' ').trim();
  const currentUser = await getCurrentUser();
  if (appleName && currentUser && !currentUser.name) {
    return updateProfile({ full_name: appleName });
  }
  return currentUser;
}

/**
 * Sends a password-reset email (Supabase's own recovery flow) - the only
 * way back in for accounts migrated from Laravel, since their bcrypt
 * password hash was never carried over (see supabase/scripts/
 * migrate-remaining-users.mjs). redirectTo mirrors performOAuthFlow's own
 * deep link so app/_layout.js's PASSWORD_RECOVERY handling (web) and
 * Linking listener (native) both recognize it and land the user on
 * app/reset-password.js instead of just silently signing them in.
 */
export async function requestPasswordReset(email) {
  const redirectTo = getAuthRedirectUrl('reset-password-callback');
  const { error } = await supabase.auth.resetPasswordForEmail(email, { redirectTo });
  if (error) throw error;
}

/**
 * Redeems the verification code from the same recovery email
 * requestPasswordReset() triggers - the primary path now, not a fallback
 * (Supabase's own docs describe it as a "6-digit" OTP, but a real one seen
 * live was 8 digits, so the app doesn't assume a fixed length anywhere).
 * The link-based path above
 * (app/reset-password-callback.js) depends on a one-time-use token surviving
 * an email client's own tap untouched, which real automated link-safety
 * scanners (Gmail's and corporate gateways' phishing/safety checks alike)
 * defeat by visiting - and so consuming - the link before the user ever
 * taps it themselves. Confirmed live: a real user's freshly requested,
 * never-clicked-by-them link consistently came back
 * "Email link is invalid or has expired" straight from Supabase's own /verify
 * endpoint (not an app-side bug - the fragment carrying that exact error
 * arrived intact). A manually-typed code can't be pre-consumed by anything
 * that isn't the user themselves reading their inbox, which is what makes
 * this the actually reliable path rather than just an alternate one.
 * Establishes the same kind of session setSession() does after a successful
 * link, so app/reset-password.js's setPasswordAfterRecovery() works
 * identically regardless of which path got the user there.
 */
export async function verifyPasswordResetCode(email, token) {
  const { error } = await supabase.auth.verifyOtp({ email, token, type: 'recovery' });
  if (error) throw error;
}

/**
 * Sets a new password using the temporary session a recovery link grants -
 * unlike changePassword() above, this deliberately does NOT verify a
 * "current" password first, since a migrated account has none to verify
 * (that's the entire reason this flow exists).
 */
export async function setPasswordAfterRecovery(newPassword, newPasswordConfirmation) {
  if (newPassword !== newPasswordConfirmation) {
    throw new Error('Passwords do not match.');
  }
  const { error } = await supabase.auth.updateUser({ password: newPassword });
  if (error) throw error;
  notifyPasswordChanged();
}

/**
 * POST-equivalent of /api/auth/logout.
 */
export async function logout() {
  const { error } = await supabase.auth.signOut();
  if (error) throw error;
}

/**
 * GET-equivalent of /api/user. Uses getUser() (not getSession()) since it
 * validates the token against the Auth server rather than trusting local
 * storage - same "returns null if the token is no longer valid" behaviour
 * the Laravel version has via its 401 handling.
 */
export async function getCurrentUser() {
  const { data: { user }, error: getUserError } = await supabase.auth.getUser();
  if (getUserError || !user) return null;

  const { data: profile, error } = await supabase
    .from('users')
    .select('*')
    .eq('id', user.id)
    .maybeSingle();
  if (error) throw error;
  if (!profile) return null;

  const normalized = normalizeUser(profile);
  normalized.officerProfile = await getOwnOfficerProfile(user.id);
  normalized.isFleetOfficer = !!normalized.officerProfile?.is_active;
  return normalized;
}

/**
 * The signed-in user's own Fleet officer row (admin-managed, migration 0188), or null. Being an officer is separate from
 * users.role, so an officer keeps their normal renter / vendor access. Never throws: a missing table (production, before the
 * Fleet Officer release) or a network hiccup just means "not an officer" - it must never block sign-in.
 */
async function getOwnOfficerProfile(userId) {
  if (!FLEET_OFFICER_ENABLED) return null;
  try {
    const { data, error } = await supabase
      .from('officer_profiles')
      .select('user_id, display_name, photo_url, masked_phone, vehicle_note, is_active')
      .eq('user_id', userId)
      .maybeSingle();
    if (error) return null;
    return data ?? null;
  } catch {
    return null;
  }
}

/**
 * PUT-equivalent of /api/user. Every real call site (app/account.js,
 * app/settings/billing-address.js) already builds `fields` in snake_case
 * matching the table's own columns directly - passed straight through, no
 * case conversion needed.
 *
 * `email` is special-cased: auth.users.email is the actual login identity,
 * not just a profile field, so it goes through supabase.auth.updateUser()
 * too (which sends a confirmation email to the new address - a real,
 * deliberate difference from Laravel's immediate change, since diverging
 * the login email from the displayed profile email would be a genuine bug,
 * not fidelity). The profile row is still updated right away so the UI
 * reflects what was typed, and email_verified_at is reset - matching the
 * "changing email/phone resets verification status" behaviour
 * account.js's docstring already documents.
 */
export async function updateProfile(fields) {
  const { email, ...profileFields } = fields;

  if (email) {
    const { error: authError } = await supabase.auth.updateUser({ email });
    if (authError) throw authError;
  }

  const updates = { ...profileFields };
  if (email) {
    updates.email = email;
    updates.email_verified_at = null;
  }
  if ('phone' in updates) {
    updates.phone_verified_at = null;
  }

  const { data: { user } } = await supabase.auth.getUser();
  const { error } = await supabase.from('users').update(updates).eq('id', user.id);
  if (error) throw error;

  return getCurrentUser();
}

/**
 * POST-equivalent of /api/user/avatar. `uri` is a local image URI from
 * expo-image-picker. fetch().arrayBuffer() works for local file:// URIs on
 * both native and web in this Expo SDK - Supabase's own documented
 * approach for Expo avatar uploads, simpler than building a multipart
 * FormData part the way the Laravel version needs to.
 */
export async function uploadAvatar(uri) {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) throw new Error('Not signed in.');

  const arrayBuffer = await fetch(uri).then((res) => res.arrayBuffer());
  const extMatch = /\.([a-zA-Z0-9]+)$/.exec(uri);
  const ext = extMatch ? extMatch[1].toLowerCase() : 'jpg';
  // avatars/<user_id>/... - matches the storage RLS policy's folder-
  // ownership convention (supabase/migrations/0003_storage_policies.sql).
  const path = `${user.id}/avatar-${Date.now()}.${ext}`;

  const { error: uploadError } = await supabase.storage
    .from('avatars')
    .upload(path, arrayBuffer, {
      contentType: `image/${ext === 'jpg' ? 'jpeg' : ext}`,
      upsert: true,
    });
  if (uploadError) throw uploadError;

  const { data: { publicUrl } } = supabase.storage.from('avatars').getPublicUrl(path);

  const { error } = await supabase.from('users').update({ avatar_url: publicUrl }).eq('id', user.id);
  if (error) throw error;

  return getCurrentUser();
}

/**
 * Matches app/settings/change-password.js's exact call shape. Supabase's
 * updateUser({password}) trusts the current session as sufficient proof of
 * identity - it has no "verify current password first" step the way
 * Laravel's endpoint does. Re-verified here first (via a throwaway client,
 * so this sign-in attempt never touches the real session) to keep the same
 * "current password is wrong" validation behaviour the screen already
 * expects.
 */
export async function changePassword({ currentPassword, newPassword, newPasswordConfirmation }) {
  if (newPassword !== newPasswordConfirmation) {
    throw new Error('New passwords do not match.');
  }

  const { data: { user } } = await supabase.auth.getUser();
  if (!user?.email) throw new Error('Not signed in.');

  const verifyClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
  const { error: verifyError } = await verifyClient.auth.signInWithPassword({
    email: user.email,
    password: currentPassword,
  });
  if (verifyError) throw new Error('Current password is incorrect.');

  const { error } = await supabase.auth.updateUser({ password: newPassword });
  if (error) throw error;
  notifyPasswordChanged();
}

/**
 * Fire-and-forget security notification, shared by changePassword() and
 * setPasswordAfterRecovery() above - both are legitimate "the password just
 * changed" events, so both fire this the same way rather than each screen
 * wiring it separately.
 */
function notifyPasswordChanged() {
  supabase.functions.invoke('send-password-changed', { body: {} }).catch(() => {});
}

/**
 * Matches app/settings/delete-account.js's exact call shape (a single
 * password argument, not an object). Supabase has no client-callable
 * "delete my own account" API - actually deleting the auth.users row needs
 * the service_role key, which must never reach client code. Calls the
 * delete-account Edge Function instead (supabase/functions/delete-account),
 * which verifies identity + password itself, server-side, before using
 * service_role internally. .functions.invoke() automatically attaches the
 * current session's access token as the Authorization header.
 */
export async function deleteAccount(password, confirmation) {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error('Not signed in.');

  const { data, error } = await supabase.functions.invoke('delete-account', {
    body: { password, confirmation },
  });
  if (error) throw error;
  if (data?.error) throw new Error(data.error);

  // The edge function already deleted the auth user server-side - signing
  // out locally just clears this device's now-invalid session, same as
  // authApi.js's original clearToken() cleanup after Laravel revokes every
  // Sanctum token.
  await supabase.auth.signOut();
}
