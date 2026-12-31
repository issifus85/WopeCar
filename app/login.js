import { useMemo, useState } from 'react';
import {
  StyleSheet,
  Text,
  View,
  TextInput,
  TouchableOpacity,
  ImageBackground,
  Keyboard,
  Platform,
  ScrollView,
  Image,
  ActivityIndicator,
} from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import { useRouter, useLocalSearchParams } from 'expo-router';
import { FontAwesome, Ionicons } from '@expo/vector-icons';
import * as AppleAuthentication from 'expo-apple-authentication';
import { COLORS, FONTS } from '../constants/theme';
import { useAppTheme } from '../contexts/ThemeContext';
import { useAuth } from '../contexts/AuthContext';
import { logSignUp, logLogin, setUserProperties } from '../services/analytics';
import { joinName, validateIdName } from '../utils/idName';

export default function LoginScreen() {
  const router = useRouter();
  const { colors } = useAppTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { redirect, ...redirectParams } = useLocalSearchParams();
  const { login, register, loginWithSocial } = useAuth();
  const [mode, setMode] = useState('signin');
  // Collected as two fields rather than one "Full Name" box so that what we
  // store lines up with the government ID these names are checked against at
  // verification time, and with checkout (app/checkout/form.js), which has
  // always asked for First/Last separately and wrote its answer back over
  // full_name - the two forms used to disagree by design.
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [socialProvider, setSocialProvider] = useState(null);
  const [error, setError] = useState(null);
  const [acceptedTerms, setAcceptedTerms] = useState(false);

  const isSignUp = mode === 'signup';
  const isBusy = isSubmitting || !!socialProvider;

  const switchMode = (nextMode) => {
    setMode(nextMode);
    setError(null);
  };

  // Same Android bug as components/LocationSearchModal.js's Modal-close
  // race, one level up: router.replace()/router.back() unmount this screen
  // while the email/password field's keyboard is often still open (tapping
  // the submit button doesn't blur the input first), and on Android the
  // keyboard's own dismiss animation racing the screen transition is what
  // produces the reported flicker on every login. Dismissing first,
  // synchronously, before any navigation call, avoids the race.
  const navigateAfterAuth = () => {
    Keyboard.dismiss();
    if (redirect) {
      router.replace({ pathname: redirect, params: redirectParams });
    } else if (router.canGoBack()) {
      router.back();
    } else {
      router.replace('/profile');
    }
  };

  const handleSubmit = async () => {
    setError(null);

    if (!email || !password) {
      setError('Please fill in your email and password.');
      return;
    }
    if (isSignUp) {
      const nameProblem = validateIdName(firstName, lastName);
      if (nameProblem) {
        setError(nameProblem);
        return;
      }
    }
    if (isSignUp && password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }
    if (isSignUp && !acceptedTerms) {
      setError('Please agree to the Terms of Service and EULA to continue.');
      return;
    }

    // Close the keyboard now, not after the request: the dismiss animation then finishes while we wait on the network,
    // instead of overlapping the auth-state change and screen transition (the Android flicker race).
    Keyboard.dismiss();
    setIsSubmitting(true);
    try {
      if (isSignUp) {
        const newUser = await register({
          // full_name stays the single source of truth that emails,
          // invoices and rental agreements already read; firstName/lastName
          // go alongside it so users.first_name / users.last_name are
          // finally populated at the point of signup rather than guessed by
          // splitting a string later.
          name: joinName(firstName, lastName),
          firstName: firstName.trim(),
          lastName: lastName.trim(),
          email,
          password,
          passwordConfirmation: confirmPassword,
          termsAcceptedAt: new Date().toISOString(),
        });
        logSignUp({ method: 'email' });
        setUserProperties({ userId: newUser.id, userType: newUser.role ?? 'renter' });
      } else {
        const loggedInUser = await login({ email, password });
        logLogin({ method: 'email' });
        setUserProperties({ userId: loggedInUser.id, userType: loggedInUser.role ?? 'renter' });
      }
      navigateAfterAuth();
    } catch (e) {
      if (e?.code === 'account_exists') {
        // Move them to Sign In with the email kept, so "Forgot password?"
        // (only shown on that tab) is right there. setMode, not switchMode,
        // because switchMode clears the message we're about to show.
        setMode('login');
        setPassword('');
        setConfirmPassword('');
      }
      setError(e.message || 'Something went wrong. Please try again.');
    } finally {
      setIsSubmitting(false);
    }
  };

  // Same action for sign-in and sign-up (the backend finds-or-creates the
  // account), so this works regardless of which tab is active.
  const handleSocialLogin = async (provider) => {
    setError(null);
    // Creating an account (Sign Up tab) requires the same Terms/EULA agreement as email signup -
    // the social buttons used to bypass the checkbox entirely (Apple 1.2).
    if (isSignUp && !acceptedTerms) {
      setError('Please agree to the Terms of Service and EULA to continue.');
      return;
    }
    Keyboard.dismiss();
    setSocialProvider(provider);
    try {
      await loginWithSocial(provider);
      navigateAfterAuth();
    } catch (e) {
      setError(e.message || 'Something went wrong. Please try again.');
    } finally {
      setSocialProvider(null);
    }
  };

  return (
    <ImageBackground
      source={require('../assets/auth-background.jpg')}
      style={styles.background}
      resizeMode="cover"
    >
      <View style={styles.overlay} />
      {/* react-native-keyboard-controller's KeyboardAvoidingView, like every other form screen (see app/checkout/form.js):
          the stock RN one fights Android edge-to-edge and made this screen visibly flicker while the keyboard opened/closed. */}
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        <ScrollView
          contentContainerStyle={styles.scrollContent}
          showsVerticalScrollIndicator={false}
        >
          <Image
            source={require('../assets/logo-mark-navy.png')}
            style={styles.logo}
            resizeMode="contain"
          />
          <Text style={styles.headline}>
            {isSignUp ? 'Create Account' : 'Welcome Back'}
          </Text>
          <Text style={styles.subheadline}>
            {isSignUp
              ? 'Sign up to start booking cars in a few clicks'
              : 'Sign in to manage your bookings'}
          </Text>

          <View style={styles.card}>
            <View style={styles.tabRow}>
              <TouchableOpacity
                style={[styles.tab, !isSignUp && styles.tabActive]}
                onPress={() => switchMode('signin')}
              >
                <Text style={[styles.tabText, !isSignUp && styles.tabTextActive]}>
                  Sign In
                </Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.tab, isSignUp && styles.tabActive]}
                onPress={() => switchMode('signup')}
              >
                <Text style={[styles.tabText, isSignUp && styles.tabTextActive]}>
                  Sign Up
                </Text>
              </TouchableOpacity>
            </View>

            {isSignUp && (
              <>
                <View style={styles.nameRow}>
                  <View style={[styles.field, styles.nameField]}>
                    <Text style={styles.label}>First Name</Text>
                    <TextInput
                      style={styles.input}
                      placeholder="Kwame"
                      placeholderTextColor={colors.textSubtle}
                      value={firstName}
                      onChangeText={setFirstName}
                      autoCapitalize="words"
                      autoComplete="given-name"
                      textContentType="givenName"
                    />
                  </View>
                  <View style={[styles.field, styles.nameField]}>
                    <Text style={styles.label}>Last Name</Text>
                    <TextInput
                      style={styles.input}
                      placeholder="Mensah"
                      placeholderTextColor={colors.textSubtle}
                      value={lastName}
                      onChangeText={setLastName}
                      autoCapitalize="words"
                      autoComplete="family-name"
                      textContentType="familyName"
                    />
                  </View>
                </View>
                {/* Said once, here, rather than as a warning after the fact:
                    the name is checked against their ID at verification, and
                    the cheapest moment to get it right is before the account
                    exists. */}
                <Text style={styles.fieldHint}>
                  Please use your name exactly as it appears on your Ghana Card, passport or
                  driver&apos;s licence. This is what we check when verifying your ID.
                </Text>
              </>
            )}

            <View style={styles.field}>
              <Text style={styles.label}>Email</Text>
              <TextInput
                style={styles.input}
                placeholder="you@example.com"
                placeholderTextColor={colors.textSubtle}
                value={email}
                onChangeText={setEmail}
                autoCapitalize="none"
                keyboardType="email-address"
              />
            </View>

            <View style={styles.field}>
              <Text style={styles.label}>Password</Text>
              <View style={styles.passwordRow}>
                <TextInput
                  style={styles.passwordInput}
                  placeholder="••••••••"
                  placeholderTextColor={colors.textSubtle}
                  value={password}
                  onChangeText={setPassword}
                  secureTextEntry={!showPassword}
                />
                <TouchableOpacity
                  onPress={() => setShowPassword((v) => !v)}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                  accessibilityLabel={showPassword ? 'Hide password' : 'Show password'}
                >
                  <FontAwesome name={showPassword ? 'eye-slash' : 'eye'} size={16} color={colors.textSubtle} />
                </TouchableOpacity>
              </View>
            </View>

            {isSignUp && (
              <View style={styles.field}>
                <Text style={styles.label}>Confirm Password</Text>
                <View style={styles.passwordRow}>
                  <TextInput
                    style={styles.passwordInput}
                    placeholder="••••••••"
                    placeholderTextColor={colors.textSubtle}
                    value={confirmPassword}
                    onChangeText={setConfirmPassword}
                    secureTextEntry={!showConfirmPassword}
                  />
                  <TouchableOpacity
                    onPress={() => setShowConfirmPassword((v) => !v)}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    accessibilityLabel={showConfirmPassword ? 'Hide password' : 'Show password'}
                  >
                    <FontAwesome name={showConfirmPassword ? 'eye-slash' : 'eye'} size={16} color={colors.textSubtle} />
                  </TouchableOpacity>
                </View>
              </View>
            )}

            {!isSignUp && (
              <TouchableOpacity style={styles.forgotLink} onPress={() => router.push({ pathname: '/forgot-password', params: email ? { email: email.trim() } : {} })}>
                <Text style={styles.forgotText}>Forgot password?</Text>
              </TouchableOpacity>
            )}

            {/* Apple 1.2.0 (User Generated Content) requires users to agree
                to terms making clear there's no tolerance for objectionable
                content/abusive users before registering. Sign-in doesn't
                re-gate on this (the account was already created under it),
                but the terms stay one tap away below the button either way. */}
            {isSignUp ? (
              <TouchableOpacity
                style={styles.termsRow}
                onPress={() => setAcceptedTerms((v) => !v)}
                activeOpacity={0.7}
              >
                <View style={[styles.checkbox, acceptedTerms && styles.checkboxChecked]}>
                  {acceptedTerms && <Ionicons name="checkmark" size={14} color={colors.white} />}
                </View>
                <Text style={styles.termsText}>
                  I agree to the{' '}
                  <Text style={styles.termsLink} onPress={() => router.push('/terms')}>Terms of Service</Text>
                  {' '}and{' '}
                  <Text style={styles.termsLink} onPress={() => router.push({ pathname: '/eula', params: { from: 'signup' } })}>EULA</Text>
                </Text>
              </TouchableOpacity>
            ) : (
              <Text style={styles.termsFootnote}>
                By continuing you agree to our{' '}
                <Text style={styles.termsLink} onPress={() => router.push('/terms')}>Terms of Service</Text>
                {' '}and{' '}
                <Text style={styles.termsLink} onPress={() => router.push({ pathname: '/eula', params: { from: 'signup' } })}>EULA</Text>
              </Text>
            )}

            {!!error && <Text style={styles.errorText}>{error}</Text>}

            <TouchableOpacity
              style={[styles.submitButton, isBusy && styles.submitButtonDisabled]}
              onPress={handleSubmit}
              disabled={isBusy}
            >
              {isSubmitting ? (
                <ActivityIndicator color={colors.white} />
              ) : (
                <Text style={styles.submitButtonText}>
                  {isSignUp ? 'Create Account' : 'Sign In'}
                </Text>
              )}
            </TouchableOpacity>

            <View style={styles.dividerRow}>
              <View style={styles.dividerLine} />
              <Text style={styles.dividerText}>or continue with</Text>
              <View style={styles.dividerLine} />
            </View>

            <View style={styles.socialRow}>
              <TouchableOpacity
                style={[styles.socialButton, isBusy && styles.socialButtonDisabled]}
                onPress={() => handleSocialLogin('google')}
                disabled={isBusy}
              >
                {socialProvider === 'google' ? (
                  <ActivityIndicator color={colors.textMuted} size="small" />
                ) : (
                  <>
                    <FontAwesome name="google" size={16} color="#DB4437" />
                    <Text style={styles.socialButtonText}>Google</Text>
                  </>
                )}
              </TouchableOpacity>

              {/* iOS only - the native module isn't available on Android/web,
                  and Apple 4.8's equivalent-login-option requirement is an
                  iOS App Store review guideline in the first place. */}
              {Platform.OS === 'ios' && (
                socialProvider === 'apple' ? (
                  <View style={[styles.socialButton, styles.socialButtonDisabled]}>
                    <ActivityIndicator color={colors.textMuted} size="small" />
                  </View>
                ) : (
                  <View style={styles.appleButtonWrap} pointerEvents={isBusy ? 'none' : 'auto'}>
                    <AppleAuthentication.AppleAuthenticationButton
                      buttonType={AppleAuthentication.AppleAuthenticationButtonType.SIGN_IN}
                      buttonStyle={AppleAuthentication.AppleAuthenticationButtonStyle.BLACK}
                      cornerRadius={10}
                      style={styles.appleButton}
                      onPress={() => handleSocialLogin('apple')}
                    />
                  </View>
                )
              )}
            </View>

            <Text style={styles.switchModeText}>
              {isSignUp ? 'Already have an account? ' : "Don't have an account? "}
              <Text
                style={styles.switchModeLink}
                onPress={() => switchMode(isSignUp ? 'signin' : 'signup')}
              >
                {isSignUp ? 'Sign In' : 'Sign Up'}
              </Text>
            </Text>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </ImageBackground>
  );
}

function createStyles(colors) {
  return StyleSheet.create({
  background: {
    flex: 1,
    width: '100%',
    height: '100%',
    overflow: 'hidden',
  },
  overlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: COLORS.teal,
    opacity: 0.8,
  },
  flex: {
    flex: 1,
  },
  scrollContent: {
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
    paddingVertical: 60,
  },
  logo: {
    width: 64,
    height: 73,
    marginBottom: 16,
  },
  headline: {
    fontFamily: FONTS.display,
    fontSize: 28,
    color: colors.white,
    textAlign: 'center',
  },
  subheadline: {
    fontFamily: FONTS.regular,
    fontSize: 14,
    color: colors.white,
    textAlign: 'center',
    marginTop: 6,
    marginBottom: 28,
    paddingHorizontal: 16,
  },
  card: {
    width: '100%',
    maxWidth: 400,
    backgroundColor: colors.surface,
    borderRadius: 16,
    padding: 20,
    shadowColor: colors.shadow,
    shadowOpacity: 0.15,
    shadowRadius: 12,
    elevation: 6,
  },
  tabRow: {
    flexDirection: 'row',
    backgroundColor: colors.divider,
    borderRadius: 10,
    padding: 4,
    marginBottom: 20,
  },
  tab: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 8,
    alignItems: 'center',
  },
  tabActive: {
    backgroundColor: colors.teal,
  },
  tabText: {
    fontFamily: FONTS.semiBold,
    fontSize: 14,
    color: colors.textMuted,
  },
  tabTextActive: {
    color: colors.white,
  },
  field: {
    marginBottom: 16,
  },
  // First/Last sit side by side so the signup card does not grow by a whole
  // extra row against the background image.
  nameRow: {
    flexDirection: 'row',
    gap: 12,
  },
  nameField: {
    flex: 1,
  },
  fieldHint: {
    fontFamily: FONTS.regular,
    fontSize: 12,
    lineHeight: 17,
    color: colors.textSubtle,
    marginTop: -6,
    marginBottom: 16,
  },
  label: {
    fontFamily: FONTS.medium,
    fontSize: 13,
    color: colors.textPrimary,
    marginBottom: 6,
  },
  input: {
    fontFamily: FONTS.regular,
    backgroundColor: colors.background,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 15,
    borderWidth: 1,
    borderColor: colors.border,
    color: colors.textPrimary,
  },
  passwordRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: colors.background,
    borderRadius: 10,
    paddingHorizontal: 14,
    borderWidth: 1,
    borderColor: colors.border,
  },
  passwordInput: {
    flex: 1,
    fontFamily: FONTS.regular,
    paddingVertical: 12,
    fontSize: 15,
    color: colors.textPrimary,
  },
  forgotLink: {
    alignSelf: 'flex-end',
    marginBottom: 20,
  },
  forgotText: {
    fontFamily: FONTS.medium,
    fontSize: 13,
    color: colors.teal,
  },
  termsRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    marginBottom: 16,
  },
  checkbox: {
    width: 20,
    height: 20,
    borderRadius: 5,
    borderWidth: 1.5,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 1,
  },
  checkboxChecked: {
    backgroundColor: colors.teal,
    borderColor: colors.teal,
  },
  termsText: {
    flex: 1,
    fontFamily: FONTS.regular,
    fontSize: 13,
    color: colors.textMuted,
    lineHeight: 18,
  },
  termsFootnote: {
    fontFamily: FONTS.regular,
    fontSize: 12,
    color: colors.textSubtle,
    textAlign: 'center',
    lineHeight: 17,
    marginBottom: 16,
  },
  termsLink: {
    fontFamily: FONTS.semiBold,
    color: colors.teal,
  },
  errorText: {
    fontFamily: FONTS.regular,
    fontSize: 13,
    color: colors.error,
    marginBottom: 16,
    textAlign: 'center',
  },
  submitButton: {
    backgroundColor: COLORS.orange,
    borderRadius: 10,
    paddingVertical: 14,
    alignItems: 'center',
    marginTop: 4,
  },
  submitButtonDisabled: {
    opacity: 0.7,
  },
  submitButtonText: {
    fontFamily: FONTS.semiBold,
    color: colors.white,
    fontSize: 16,
  },
  dividerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginTop: 20,
  },
  dividerLine: {
    flex: 1,
    height: 1,
    backgroundColor: colors.border,
  },
  dividerText: {
    fontFamily: FONTS.regular,
    fontSize: 12,
    color: colors.textSubtle,
  },
  socialRow: {
    flexDirection: 'row',
    gap: 12,
    marginTop: 16,
  },
  socialButton: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    borderRadius: 10,
    paddingVertical: 12,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  socialButtonDisabled: {
    opacity: 0.7,
  },
  socialButtonText: {
    fontFamily: FONTS.semiBold,
    fontSize: 14,
    color: colors.textPrimary,
  },
  appleButtonWrap: {
    flex: 1,
  },
  appleButton: {
    width: '100%',
    height: 44,
  },
  switchModeText: {
    fontFamily: FONTS.regular,
    fontSize: 13,
    color: colors.textMuted,
    textAlign: 'center',
    marginTop: 18,
  },
  switchModeLink: {
    fontFamily: FONTS.semiBold,
    color: colors.teal,
  },
  });
}
