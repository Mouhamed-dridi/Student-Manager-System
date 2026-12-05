import { useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Eye, EyeOff } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { errorMessage, legacyLogin } from "@/lib/api";
import {
  DEV_OPERATOR_CREDENTIALS,
  isAuthMode,
  isMissingSchemaError,
  MISSING_AUTH_SCHEMA_MESSAGE,
  requestPasswordReset,
  resolveActor,
  signInOperatorViaAuth,
  signInWithEmail,
  signOut,
} from "@/lib/auth";
import { useBranding } from "@/lib/branding";
import { useI18n } from "@/lib/i18n";
import { setRole, setCurrentStudentId, setCurrentTeacherId } from "@/lib/session";

const BLOCKED_MESSAGE = "Access has been blocked by the center.";
const INVALID_MESSAGE = "Incorrect name or password.";
const AMBIGUOUS_MESSAGE =
  "This name matches more than one account. Sign in with your email address.";
const UNLINKED_MESSAGE =
  "This account is not linked to a profile yet. Contact an administrator.";
const RESET_SENT_MESSAGE =
  "If that email exists, a reset link is on its way. Check your inbox.";
const EMAIL_UNCONFIRMED_MESSAGE =
  "Please confirm your email address first. Check your inbox.";
const EMAIL_PROVIDER_DISABLED_MESSAGE =
  "Email sign-in is disabled in Supabase. Enable it under Authentication → Providers, then try again.";
const TOO_MANY_ATTEMPTS_MESSAGE =
  "Too many sign-in attempts. Wait a moment and try again.";
const LOGIN_FAILED_MESSAGE = "Sign-in failed. Please try again.";

/**
 * Maps the English Supabase Auth failures a login screen actually sees onto
 * localizable copy. Anything unrecognised is passed through as-is: Supabase
 * Auth messages are written for end users, and `t()` still translates the ones
 * that happen to be dictionary keys.
 */
function mapAuthError(message: string): string {
  if (/invalid login credentials/i.test(message)) return INVALID_MESSAGE;
  if (/email not confirmed/i.test(message)) return EMAIL_UNCONFIRMED_MESSAGE;
  if (/email (logins?|signups?) (are|is) disabled/i.test(message)) {
    return EMAIL_PROVIDER_DISABLED_MESSAGE;
  }
  if (/security purposes|too many requests|rate limit/i.test(message)) {
    return TOO_MANY_ATTEMPTS_MESSAGE;
  }
  return message;
}

/** True when the failure is "run supabase/operators-auth-migration.sql". */
function isMigrationHint(err: unknown): boolean {
  return (
    isMissingSchemaError(err) ||
    errorMessage(err) === MISSING_AUTH_SCHEMA_MESSAGE
  );
}

export default function LoginPage() {
  const navigate = useNavigate();
  // Set by SessionTimeoutGuard when an idle timeout signs the user out. Router
  // state is read purely during render, so it is stable under StrictMode.
  const location = useLocation();
  const expired = Boolean(
    (location.state as { sessionExpired?: boolean } | null)?.sessionExpired,
  );
  const { t } = useI18n();
  // Settings are fetched once at bootstrap in main.tsx (center_settings row 1)
  // and published here, so the branding costs no extra request and survives
  // every Save through the reactive store.
  const { systemName, universityName, logoUrl } = useBranding();
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);

  /** Stores the cookie session and opens the matching portal. */
  function enterPortal(role: string, personId?: string | null) {
    setRole(role);
    if (role === "teacher" && personId) setCurrentTeacherId(personId);
    if (role === "student" && personId) setCurrentStudentId(personId);
    navigate(
      role === "teacher"
        ? "/teacher"
        : role === "student"
          ? "/student"
          : "/dashboard",
    );
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");

    const query = name.trim();

    setSubmitting(true);
    try {
      if (isAuthMode) {
        try {
          await signInWithEmail(query, password);
        } catch (err) {
          setError(t(mapAuthError(errorMessage(err))));
          return;
        }

        let actor;
        try {
          actor = await resolveActor();
        } catch (err) {
          await signOut();
          setError(
            isMigrationHint(err)
              ? t(MISSING_AUTH_SCHEMA_MESSAGE)
              : t(LOGIN_FAILED_MESSAGE),
          );
          return;
        }
        if (!actor) {
          await signOut();
          setError(t(UNLINKED_MESSAGE));
          return;
        }
        if (actor.blocked) {
          await signOut();
          setError(t(BLOCKED_MESSAGE));
          return;
        }
        enterPortal(actor.role, actor.personId);
        return;
      }

      // Development-only shortcut (`npm run dev`): the old admin/admin123 pair.
      // Compiled out of production builds — see DEV_OPERATOR_CREDENTIALS.
      if (
        DEV_OPERATOR_CREDENTIALS &&
        query.toLowerCase() === DEV_OPERATOR_CREDENTIALS.identifier &&
        password === DEV_OPERATOR_CREDENTIALS.password
      ) {
        enterPortal("operator");
        return;
      }

      // Legacy mode: the password is checked by the legacy_login() RPC, so no
      // student/teacher row (and no password) is ever downloaded.
      const result = await legacyLogin(query, password);
      if (result) {
        if (result.blocked) {
          setError(t(BLOCKED_MESSAGE));
          return;
        }
        if (result.ambiguous) {
          setError(t(AMBIGUOUS_MESSAGE));
          return;
        }
        enterPortal(result.role, result.personId);
        return;
      }

      // Operators have no legacy password column: they belong to
      // `public.operators` and sign in through Supabase Auth even while the
      // rest of the app is still on cookie login. The role comes from
      // current_actor(), so only a real operator row reaches /dashboard.
      const operator = await signInOperatorViaAuth(query, password);
      if (operator === "ok") {
        enterPortal("operator");
        return;
      }
      if (operator === "blocked") {
        setError(t(BLOCKED_MESSAGE));
        return;
      }
      if (operator === "unavailable") {
        setError(t(MISSING_AUTH_SCHEMA_MESSAGE));
        return;
      }
      setError(t(INVALID_MESSAGE));
    } catch (err) {
      // Postgres/PostgREST messages name tables and functions: keep them in the
      // console, show the operator either the missing-migration hint or one
      // neutral sentence. Never echo a raw database error to a login screen.
      console.error("Login failed:", err);
      setError(
        isMigrationHint(err)
          ? t(MISSING_AUTH_SCHEMA_MESSAGE)
          : t(LOGIN_FAILED_MESSAGE),
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-background">
      <Card className="w-full max-w-sm">
        <CardHeader className="text-center">
          {logoUrl && (
            <img
              src={logoUrl}
              alt={t("University logo")}
              className="mx-auto mb-4 h-16 w-auto max-w-[12rem] object-contain"
            />
          )}
          <CardTitle className="text-2xl font-semibold">
            {t("{system} Login", { system: systemName })}
          </CardTitle>
          {universityName && (
            <p className="mt-1 text-sm text-muted-foreground">
              {universityName}
            </p>
          )}
        </CardHeader>
        <CardContent>
          {expired && (
            <p
              role="status"
              className="mb-4 rounded-md border border-border bg-muted px-3 py-2 text-sm text-muted-foreground"
            >
              {t("Your session expired. Please sign in again.")}
            </p>
          )}
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="name">
                {isAuthMode ? t("Email") : t("Name or email")}
              </Label>
              <Input
                id="name"
                type={isAuthMode ? "email" : "text"}
                placeholder={
                  isAuthMode
                    ? t("Enter your email address")
                    : t("Enter your name or email")
                }
                value={name}
                onChange={(e) => setName(e.target.value)}
                autoComplete="username"
                required
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="password">{t("Password")}</Label>
              <div className="relative">
                <Input
                  id="password"
                  type={showPassword ? "text" : "password"}
                  placeholder={t("Enter your password")}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="pr-8"
                  required
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={
                    showPassword ? t("Hide password") : t("Show password")
                  }
                  className="absolute top-1/2 right-0.5 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  onClick={() => setShowPassword((visible) => !visible)}
                >
                  {showPassword ? (
                    <EyeOff className="h-3.5 w-3.5" />
                  ) : (
                    <Eye className="h-3.5 w-3.5" />
                  )}
                </Button>
              </div>
            </div>
            {error && <p className="text-sm text-destructive">{error}</p>}
            <Button type="submit" className="w-full" disabled={submitting}>
              {submitting ? t("Checking…") : t("Login")}
            </Button>
            {isAuthMode && (
              <button
                type="button"
                className="w-full text-center text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                onClick={() => setResetOpen(true)}
              >
                {t("Forgot password?")}
              </button>
            )}
          </form>
        </CardContent>
      </Card>

      {resetOpen && (
        <ForgotPasswordDialog
          onClose={() => setResetOpen(false)}
          initialEmail={name.includes("@") ? name.trim() : ""}
        />
      )}
    </div>
  );
}

/** Sends the Supabase Auth reset email. Rendered only in auth mode. */
function ForgotPasswordDialog({
  initialEmail,
  onClose,
}: {
  initialEmail: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [email, setEmail] = useState(initialEmail);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState("");

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      await requestPasswordReset(email.trim());
      setSent(true);
    } catch (err) {
      setError(t(mapAuthError(errorMessage(err))));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("Reset password")}</DialogTitle>
          <DialogDescription>
            {t("Enter your email address and we'll send you a reset link.")}
          </DialogDescription>
        </DialogHeader>
        {sent ? (
          <p className="text-sm text-muted-foreground">{t(RESET_SENT_MESSAGE)}</p>
        ) : (
          <form onSubmit={submit} className="space-y-3">
            <div className="space-y-2">
              <Label htmlFor="reset-email">{t("Email")}</Label>
              <Input
                id="reset-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </div>
            {error && <p className="text-sm text-destructive">{error}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose}>
                {t("Cancel")}
              </Button>
              <Button type="submit" disabled={busy}>
                {busy ? t("Sending…") : t("Send reset link")}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
