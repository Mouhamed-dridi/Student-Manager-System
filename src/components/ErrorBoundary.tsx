// React error boundary. This must be a class component - hooks cannot catch a
// child's render, and a `try/catch` in a parent does not either: a component
// that throws while rendering propagates all the way up to the nearest boundary,
// and with no boundary React unmounts the whole tree, which the user sees as a
// blank page.
//
// Each boundary keeps its own fallback, so one failing section degrades to an
// inline note instead of taking the surrounding page with it. To clear a caught
// error, either pass a `key` (which remounts the boundary) or call the `reset`
// callback handed to a function fallback.

import { Component } from "react";
import type { ErrorInfo, ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/lib/i18n";

interface ErrorBoundaryProps {
  children: ReactNode;
  /**
   * Shown instead of the children after a child throws. Pass a function to get
   * the error and a `reset` callback (e.g. to navigate away or retry).
   */
  fallback?: ReactNode | ((error: Error, reset: () => void) => ReactNode);
  /** Full-viewport treatment for the application root boundary. */
  fullScreen?: boolean;
  /** Optional "safe view" link, used by the root boundary (e.g. `/login`). */
  safeHref?: string;
}

interface ErrorBoundaryState {
  error: Error | null;
}

interface ErrorFallbackProps {
  error: Error;
  reset: () => void;
  fullScreen?: boolean;
  safeHref?: string;
}

/**
 * Localized default fallback. It is a function component (not the class) so the
 * copy follows the active language through `useI18n`.
 */
function ErrorFallback({
  error,
  reset,
  fullScreen = false,
  safeHref,
}: ErrorFallbackProps) {
  const { t } = useI18n();

  const actions = (
    <>
      <Button variant="outline" size="sm" onClick={reset}>
        {t("Try again")}
      </Button>
      {fullScreen && (
        <Button
          variant="outline"
          size="sm"
          onClick={() => window.location.reload()}
        >
          {t("Reload page")}
        </Button>
      )}
      {fullScreen && safeHref && (
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            window.location.href = safeHref;
          }}
        >
          {t("Back to login")}
        </Button>
      )}
    </>
  );

  if (fullScreen) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background p-6">
        <div className="w-full max-w-md text-center">
          <p className="text-lg font-semibold text-destructive">
            {t("This section could not be displayed.")}
          </p>
          <p className="mt-2 break-words text-sm text-muted-foreground">
            {error.message || t("An unexpected error occurred.")}
          </p>
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            {actions}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="rounded-xl border border-destructive/40 bg-destructive/5 p-4">
      <p className="text-sm font-medium text-destructive">
        {t("This section could not be displayed.")}
      </p>
      <p className="mt-1 text-sm text-muted-foreground">
        {error.message || t("An unexpected error occurred.")}
      </p>
      <div className="mt-3">{actions}</div>
    </div>
  );
}

export default class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // Kept in the console so the real cause is still diagnosable.
    console.error("[ErrorBoundary] a child component threw while rendering:", error);
    console.error("[ErrorBoundary] component stack:", info.componentStack);
  }

  reset = () => {
    this.setState({ error: null });
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    const { fallback, fullScreen, safeHref } = this.props;
    if (typeof fallback === "function") return fallback(error, this.reset);
    if (fallback !== undefined) return fallback;

    return (
      <ErrorFallback
        error={error}
        reset={this.reset}
        fullScreen={fullScreen}
        safeHref={safeHref}
      />
    );
  }
}
