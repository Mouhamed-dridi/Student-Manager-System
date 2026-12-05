// Supabase Auth bridge for the Phase 2 rollout.
//
// The app has two login modes, selected by `VITE_AUTH_MODE`:
//
//   legacy (default) — the cookie login in LoginPage.tsx, password checked by
//                      the `legacy_login()` RPC (never by downloading tables).
//   auth             — `supabase.auth.signInWithPassword`, then
//                      `current_actor()` resolves the app role/person id.
//
// Operators use Supabase Auth in both modes: they have no legacy password
// column, and `admin`/`admin123` no longer exists.
//
// Nothing here is imported by the legacy path at runtime; the mode is a plain
// compile-time constant, so Vite can still tree-shake the unused branch.

import { supabase } from "@/lib/supabase";

export type AuthMode = "auth" | "legacy";

/** `VITE_AUTH_MODE=auth` switches the SPA to Supabase Auth. */
export const AUTH_MODE: AuthMode =
  import.meta.env.VITE_AUTH_MODE === "auth" ? "auth" : "legacy";

export const isAuthMode = AUTH_MODE === "auth";

/**
 * Development-only operator shortcut: the old `admin` / `admin123` pair, usable
 * from `npm run dev` only.
 *
 * `import.meta.env.DEV` is inlined as `true`/`false` at build time, so
 * `npm run build` folds this to `null` and drops the credentials with the dead
 * branch — a production bundle never contains them. Real operators always sign
 * in through Supabase Auth + `public.operators`; this exists so local work does
 * not need the auth rollout first. It is also skipped in `VITE_AUTH_MODE=auth`,
 * because that mode clears any session `current_actor()` cannot confirm.
 */
export const DEV_OPERATOR_CREDENTIALS = import.meta.env.DEV
  ? { identifier: "admin", password: "admin123" }
  : null;

export type ActorRole = "operator" | "teacher" | "student";

export interface Actor {
  role: ActorRole;
  /** `teachers.id` / `students.id`; null for operators. */
  personId: string | null;
  fullName: string;
  email: string;
  blocked: boolean;
}

interface CurrentActorRow {
  role: ActorRole;
  person_id: string | null;
  full_name: string | null;
  email: string | null;
  blocked: boolean | null;
}

/**
 * Shown when the RPCs/tables the login needs have not been created yet.
 *
 * The i18n dictionary is keyed by the English copy, so `t()` on this exact
 * string renders the French sentence when the UI is French and falls back to
 * the English one otherwise. The SQL file name is never translated.
 */
export const MISSING_AUTH_SCHEMA_MESSAGE =
  "The database login setup is incomplete. Run supabase/operators-auth-migration.sql in the Supabase SQL Editor, then reload.";

/**
 * True when the error means "the RPC/table this mode needs is missing".
 * Accepts the raw PostgREST error (`code`/`message`) and a plain `Error`
 * re-thrown by `api.ts`, so callers can share one check.
 */
export function isMissingSchemaError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, message } = error as { code?: string; message?: string };
  const text = message ?? "";
  return (
    code === "PGRST202" ||
    code === "PGRST205" ||
    code === "42883" ||
    code === "42P01" ||
    /could not find the function|could not find the table|does not exist/i.test(
      text,
    )
  );
}

/** Signs in with email + password. Throws a readable error. */
export async function signInWithEmail(
  email: string,
  password: string,
): Promise<void> {
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) throw error;
}

/** Ends the Supabase Auth session. Never throws. */
export async function signOut(): Promise<void> {
  try {
    await supabase.auth.signOut();
  } catch {
    // A missing/expired session is already signed out.
  }
}

/** The current Supabase Auth session, or null. */
export async function getAuthSession() {
  try {
    const { data } = await supabase.auth.getSession();
    return data.session ?? null;
  } catch {
    return null;
  }
}

/**
 * Resolves the signed-in auth user to an app actor through `current_actor()`.
 * Returns null when the user is not linked to any person/operator row.
 */
export async function resolveActor(): Promise<Actor | null> {
  const { data, error } = await supabase.rpc("current_actor");
  if (error) {
    if (isMissingSchemaError(error)) {
      throw new Error(MISSING_AUTH_SCHEMA_MESSAGE);
    }
    throw new Error(error.message);
  }
  const row = (Array.isArray(data) ? data[0] : data) as
    | CurrentActorRow
    | null
    | undefined;
  if (!row) return null;
  return {
    role: row.role,
    personId: row.person_id ?? null,
    fullName: row.full_name ?? "",
    email: row.email ?? "",
    blocked: row.blocked === true,
  };
}

/**
 * Outcome of an operator sign-in attempt:
 *   ok          — a non-blocked operator; the caller may open /dashboard.
 *   blocked     — the password was right but the operator row is blocked.
 *   unavailable — the credentials were accepted but `current_actor()` could not
 *                 run, i.e. the auth SQL is only half applied.
 *   invalid     — bad password, a teacher/student auth account, an unmapped user,
 *                 or a lookup that could not run. Deliberately indistinguishable.
 */
export type OperatorSignInResult = "ok" | "blocked" | "unavailable" | "invalid";

/**
 * Operator sign-in for the legacy cookie mode.
 *
 * Operators have no `password` column on a people table, so the only credential
 * they have is a Supabase Auth account linked to a `public.operators` row (by
 * `auth_user_id`, else by email). A teacher/student auth account is refused
 * here — those portals use `legacy_login()` while the flag is off — and a
 * blocked operator is only reported after the password matched, so the result
 * never reveals whether an address exists to someone who cannot authenticate.
 */
export async function signInOperatorViaAuth(
  email: string,
  password: string,
): Promise<OperatorSignInResult> {
  try {
    const { error } = await supabase.auth.signInWithPassword({
      email,
      password,
    });
    if (error) return "invalid";
    const actor = await resolveActor();
    if (actor?.role === "operator") {
      if (!actor.blocked) return "ok";
      await signOut();
      return "blocked";
    }
  } catch (err) {
    // A signed-in user whose role could not be resolved because the migration
    // is missing must not be reported as "wrong password".
    if (
      isMissingSchemaError(err) ||
      (err instanceof Error && err.message === MISSING_AUTH_SCHEMA_MESSAGE)
    ) {
      await signOut();
      return "unavailable";
    }
  }
  await signOut();
  return "invalid";
}

/** Sends the Supabase "reset password" email. */
export async function requestPasswordReset(email: string): Promise<void> {
  const { error } = await supabase.auth.resetPasswordForEmail(email, {
    redirectTo: `${window.location.origin}/login`,
  });
  if (error) throw error;
}

/** Re-resolves the actor whenever the auth session changes (token refresh, sign-out). */
export function onAuthStateChange(
  handler: (signedIn: boolean) => void,
): () => void {
  const { data } = supabase.auth.onAuthStateChange((_event, session) => {
    handler(Boolean(session));
  });
  return () => data.subscription.unsubscribe();
}
