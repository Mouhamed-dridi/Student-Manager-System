import { useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Eye, EyeOff } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { errorMessage, listStudents, listTeachers } from "@/lib/api";
import { useBranding } from "@/lib/branding";
import { useI18n } from "@/lib/i18n";
import { setRole, setCurrentStudentId, setCurrentTeacherId } from "@/lib/session";

const BLOCKED_MESSAGE = "Access has been blocked by the center.";
const INVALID_MESSAGE = "Incorrect name or password.";
const AMBIGUOUS_MESSAGE =
  "This name matches more than one account. Sign in with your email address.";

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

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");

    const query = name.trim();

    if (query === "admin" && password === "admin123") {
      setRole("operator");
      navigate("/dashboard");
      return;
    }

    setSubmitting(true);
    try {
      const [teachers, students] = await Promise.all([
        listTeachers(),
        listStudents(),
      ]);

      // Identity is matched case-insensitively, and the unique `email` column is
      // tried before the display name: names are not unique (two students called
      // "Ali Ben Salah" is normal) and they change when a profile is edited, so
      // the email is the stable, collision-free way in. Accounts created without
      // an email keep working through the name fallback.
      //
      // Name and password are matched together rather than name-first, so a
      // wrong password on the first of two same-named people can no longer hide
      // the second one.
      const lowerQuery = query.toLowerCase();
      const matchesEmail = (email: string) =>
        email.trim().toLowerCase() === lowerQuery;
      const matchesName = (fullName: string) =>
        fullName.trim().toLowerCase() === lowerQuery;

      // A name shared by several accounts is ambiguous, so it is reported
      // instead of silently signing in to whichever row came back first.
      function pickAccount<
        T extends {
          fullName: string;
          email?: string | null;
          password?: string;
        },
      >(people: T[]): { account: T | null; ambiguous: boolean } {
        const byEmail = people.find(
          (person) =>
            matchesEmail(person.email ?? "") && person.password === password,
        );
        if (byEmail) return { account: byEmail, ambiguous: false };

        const byName = people.filter(
          (person) =>
            matchesName(person.fullName) && person.password === password,
        );
        return { account: byName[0] ?? null, ambiguous: byName.length > 1 };
      }

      const teacherMatch = pickAccount(teachers);
      const teacher = teacherMatch.account;
      if (teacher) {
        if (teacher.blocked === true) {
          setError(t(BLOCKED_MESSAGE));
          return;
        }
        setRole("teacher");
        setCurrentTeacherId(teacher.id);
        navigate("/teacher");
        return;
      }

      const studentMatch = pickAccount(students);
      const student = studentMatch.account;
      if (student) {
        if (student.blocked === true) {
          setError(t(BLOCKED_MESSAGE));
          return;
        }
        setRole("student");
        setCurrentStudentId(student.id);
        navigate("/student");
        return;
      }

      if (teacherMatch.ambiguous || studentMatch.ambiguous) {
        setError(t(AMBIGUOUS_MESSAGE));
        return;
      }

      setError(t(INVALID_MESSAGE));
    } catch (err) {
      setError(errorMessage(err));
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
              <Label htmlFor="name">{t("Name or email")}</Label>
              <Input
                id="name"
                placeholder={t("Enter your name or email")}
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
            {error && (
              <p className="text-sm text-destructive">{error}</p>
            )}
            <Button type="submit" className="w-full" disabled={submitting}>
              {submitting ? t("Checking…") : t("Login")}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
