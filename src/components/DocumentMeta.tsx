import { useEffect } from "react";
import { useLocation } from "react-router-dom";
import { useBranding } from "@/lib/branding";
import { useI18n } from "@/lib/i18n";

/**
 * Portal label appended to the document title. Sections are state, not routes,
 * so the route is the only stable navigation signal available here.
 */
const ROUTE_LABELS: Record<string, string> = {
  "/login": "Login",
  "/dashboard": "Dashboard",
  "/teacher": "Teacher Portal",
  "/student": "Student Portal",
};

/**
 * Keeps `document.documentElement.lang` and `document.title` in sync with the
 * active language, the center's `system_name` and the current portal.
 *
 * `setLanguage()` already writes `lang` when the language changes; repeating it
 * here also covers the settings read that lands after the first paint.
 */
export default function DocumentMeta() {
  const { t, language } = useI18n();
  const branding = useBranding();
  const { pathname } = useLocation();

  useEffect(() => {
    document.documentElement.lang = language;
  }, [language]);

  useEffect(() => {
    const label = t(ROUTE_LABELS[pathname] ?? "Student Manager System");
    document.title = `${branding.systemName} · ${label}`;
  }, [branding.systemName, pathname, t]);

  return null;
}
