// Tiny cookie helpers that replace localStorage for session state.
// Cookies are sent with every request but carry only tiny opaque values
// (a role string and two UUIDs), so the overhead is negligible.
//
// In `VITE_AUTH_MODE=auth` these cookies are a UI hint only: the Supabase Auth
// session is the real credential, and clearSession() also signs it out.

import { signOut } from "@/lib/auth";

function setCookie(key: string, value: string) {
  document.cookie = `${key}=${encodeURIComponent(value)}; path=/; max-age=86400; SameSite=Lax`;
}

function getCookie(key: string): string | null {
  const match = document.cookie.match(new RegExp(`(?:^|; )${key}=([^;]*)`));
  return match ? decodeURIComponent(match[1]) : null;
}

function removeCookie(key: string) {
  document.cookie = `${key}=; path=/; max-age=0; SameSite=Lax`;
}

// ----- role ----------------------------------------------------------

export function getRole(): string | null {
  return getCookie("role");
}

export function setRole(role: string) {
  setCookie("role", role);
}

// ----- person ids ----------------------------------------------------

export function getCurrentStudentId(): string | null {
  return getCookie("currentStudentId");
}

export function setCurrentStudentId(id: string) {
  setCookie("currentStudentId", id);
}

export function getCurrentTeacherId(): string | null {
  return getCookie("currentTeacherId");
}

export function setCurrentTeacherId(id: string) {
  setCookie("currentTeacherId", id);
}

// ----- bulk helpers --------------------------------------------------

// Section memory is kept in sessionStorage per role (ViewHistoryProvider).
// Logging out clears it so another account never inherits the last section.
const SECTION_STORAGE_KEYS = [
  "ssm-active-section:operator",
  "ssm-active-section:teacher",
  "ssm-active-section:student",
];

export function clearSession() {
  removeCookie("role");
  removeCookie("currentStudentId");
  removeCookie("currentTeacherId");
  for (const key of SECTION_STORAGE_KEYS) {
    try {
      window.sessionStorage.removeItem(key);
    } catch {
      // Storage can be unavailable in private mode; nothing to clear then.
    }
  }
  // The Supabase session is the real credential, so ending the cookie session
  // must end it too — including operators, who sign in through Supabase Auth
  // even in legacy mode. No session means this is a no-op.
  // Fire-and-forget: every caller is sync.
  void signOut();
}
