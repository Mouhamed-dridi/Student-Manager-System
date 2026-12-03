import { useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { getCachedSettings } from "@/lib/api";
import { clearSession, getRole } from "@/lib/session";

/**
 * Activity that proves someone is still at the keyboard. Passive listeners only,
 * so scrolling and typing never block the page.
 */
const ACTIVITY_EVENTS = [
  "pointerdown",
  "keydown",
  "wheel",
  "touchstart",
  "focus",
] as const;

/** How often the idle clock is compared. Cheap, and fine-grained enough. */
const CHECK_INTERVAL_MS = 15_000;
const MINUTE_MS = 60_000;

/**
 * Enforces the operator's `session_timeout_minutes` center setting.
 *
 * That setting is editable in Settings > General and stored on
 * `center_settings`, but nothing used to read it: sessions were a flat 24-hour
 * cookie. This turns it into real behaviour — after N idle minutes the session
 * cookies are cleared and the user is sent back to /login carrying the reason
 * in router state, which the login card explains. `0` keeps the previous
 * never-expire behaviour, matching the field's own hint text.
 *
 * The guard re-arms on every route change: `App` renders it once, so without the
 * `pathname` dependency it would read `getRole()` before login, do nothing, and
 * then never start after the user signs in.
 */
export default function SessionTimeoutGuard() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const lastActivity = useRef(Date.now());

  useEffect(() => {
    // Signed out (login page, first boot): nothing to expire.
    if (getRole() === null) return;

    const minutes = getCachedSettings().sessionTimeoutMinutes;
    const limitMs =
      typeof minutes === "number" && Number.isFinite(minutes) && minutes > 0
        ? minutes * MINUTE_MS
        : null;
    // 0 (or a missing setting) disables the idle timeout.
    if (limitMs === null) return;

    lastActivity.current = Date.now();
    const markActive = () => {
      lastActivity.current = Date.now();
    };

    for (const event of ACTIVITY_EVENTS) {
      window.addEventListener(event, markActive, { passive: true });
    }

    const timer = window.setInterval(() => {
      if (Date.now() - lastActivity.current < limitMs) return;
      window.clearInterval(timer);
      clearSession();
      // Router state, not sessionStorage: it is read purely during render on
      // /login, survives StrictMode's double render, and disappears with the
      // next navigation. It only carries "why", never any authorisation.
      navigate("/login", { replace: true, state: { sessionExpired: true } });
    }, CHECK_INTERVAL_MS);

    return () => {
      window.clearInterval(timer);
      for (const event of ACTIVITY_EVENTS) {
        window.removeEventListener(event, markActive);
      }
    };
  }, [navigate, pathname]);

  return null;
}
