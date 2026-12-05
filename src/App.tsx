import { Suspense, useEffect, useState } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import LoginPage from "@/pages/LoginPage";
import DashboardPage from "@/pages/DashboardPage";
import StudentLayout from "@/pages/student-portal/StudentLayout";
import TeacherLayout from "@/pages/teacher-portal/TeacherLayout";
import DocumentMeta from "@/components/DocumentMeta";
import { DataLoading } from "@/components/DataState";
import { LicenseLockScreen } from "@/components/LicenseLockScreen";
import {
  refreshLicense,
  useLicense,
  watchLicenseChanges,
} from "@/lib/licenseStore";
import {
  clearSession,
  getRole,
  setCurrentStudentId,
  setCurrentTeacherId,
  setRole,
} from "@/lib/session";
import { getAuthSession, isAuthMode, resolveActor } from "@/lib/auth";
import SessionTimeoutGuard from "@/components/SessionTimeoutGuard";
import { useI18n } from "@/lib/i18n";

function homeFor(role: string | null) {
  if (role === "student") return "/student";
  if (role === "teacher") return "/teacher";
  return "/dashboard";
}

function OperatorRoute({ children }: { children: React.ReactNode }) {
  const role = getRole();
  return role === "operator" ? (
    <>{children}</>
  ) : (
    <Navigate to={role === "student" ? "/student" : "/login"} replace />
  );
}

function StudentRoute({ children }: { children: React.ReactNode }) {
  const role = getRole();
  return role === "student" ? (
    <>{children}</>
  ) : (
    <Navigate to={role === "operator" ? "/dashboard" : "/login"} replace />
  );
}

function TeacherRoute({ children }: { children: React.ReactNode }) {
  const role = getRole();
  return role === "teacher" ? (
    <>{children}</>
  ) : (
    <Navigate
      to={
        role === "operator"
          ? "/dashboard"
          : role === "student"
            ? "/student"
            : "/login"
      }
      replace
    />
  );
}

/**
 * Full-app license gate.
 *
 * Reads `center_settings` row id = 1 before anything else renders and swaps the
 * whole route tree for the lock screen when `license_expires_at` is missing or
 * in the past. The gate is re-evaluated by the shared license store, so
 * activating a key on the lock screen (or in Settings, or in another tab over
 * the realtime channel) unlocks the workspace without a reload.
 */
function LicenseGate({ children }: { children: React.ReactNode }) {
  const { loaded, locked, expiresAt, error } = useLicense();

  useEffect(() => {
    void refreshLicense();
    return watchLicenseChanges();
  }, []);

  // A cached, still-valid expiry renders the app immediately while the row is
  // re-read in the background; anything else waits for the authoritative read
  // instead of flashing the workspace for an expired license.
  if (!loaded && locked) return <LicenseLockScreen mode="checking" />;

  if (locked) {
    return (
      <LicenseLockScreen
        mode="locked"
        expiresAt={expiresAt}
        readError={error}
      />
    );
  }

  return <>{children}</>;
}

/**
 * Supabase Auth session gate.
 *
 * The cookie role is a UI hint, not a credential: whenever a Supabase session
 * exists (auth mode, or an operator signed in through Supabase Auth while the
 * rest of the app still uses cookie login) this resolves the auth user through
 * `current_actor()` and rewrites the cookies from the authoritative answer, so
 * editing `document.cookie` cannot switch portals. In auth mode a missing
 * session, an unmapped user, a blocked user or a failed lookup clears every
 * cookie and falls through to /login. Legacy teacher/student logins have no
 * Supabase session, so their cookie session is left untouched.
 */
function AuthGate({ children }: { children: React.ReactNode }) {
  const { t } = useI18n();
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      try {
        const session = await getAuthSession();
        if (cancelled) return;
        if (!session) {
          // No Supabase session: auth mode has nothing to trust, legacy mode
          // keeps its own cookie login.
          if (isAuthMode) clearSession();
          return;
        }
        const actor = await resolveActor();
        if (cancelled) return;
        if (!actor || actor.blocked) {
          clearSession();
          return;
        }
        setRole(actor.role);
        if (actor.role === "teacher" && actor.personId) {
          setCurrentTeacherId(actor.personId);
        } else if (actor.role === "student" && actor.personId) {
          setCurrentStudentId(actor.personId);
        }
      } catch {
        // Auth mode fails closed: an editable cookie must never stand in for a
        // session that could not be verified. Legacy cookie logins keep their
        // session so a missing migration does not lock the workspace out.
        if (isAuthMode) clearSession();
      } finally {
        if (!cancelled) setReady(true);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  if (!ready) {
    return (
      <div className="p-6">
        <DataLoading label={t("Loading…")} />
      </div>
    );
  }

  return <>{children}</>;
}

export default function App() {
  const { t } = useI18n();
  return (
    <>
      <DocumentMeta />
      <LicenseGate>
        <AuthGate>
          <SessionTimeoutGuard />
          <Suspense
            fallback={
              <div className="p-6">
                <DataLoading label={t("Loading…")} />
              </div>
            }
          >
            <Routes>
              <Route
                path="/login"
                element={
                  getRole() === null ? (
                    <LoginPage />
                  ) : (
                    <Navigate to={homeFor(getRole())} replace />
                  )
                }
              />
              <Route
                path="/dashboard"
                element={
                  <OperatorRoute>
                    <DashboardPage />
                  </OperatorRoute>
                }
              />
              <Route
                path="/student"
                element={
                  <StudentRoute>
                    <StudentLayout />
                  </StudentRoute>
                }
              />
              <Route
                path="/teacher"
                element={
                  <TeacherRoute>
                    <TeacherLayout />
                  </TeacherRoute>
                }
              />
              <Route
                path="*"
                element={
                  <Navigate
                    to={
                      getRole() === "student"
                        ? "/student"
                        : getRole() === "teacher"
                          ? "/teacher"
                          : "/login"
                    }
                    replace
                  />
                }
              />
            </Routes>
          </Suspense>
        </AuthGate>
      </LicenseGate>
    </>
  );
}
