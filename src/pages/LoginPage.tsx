import { useState } from "react";
import { useNavigate } from "react-router-dom";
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

export default function LoginPage() {
  const navigate = useNavigate();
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

      const teacher = teachers.find((t) => t.fullName.trim() === query);
      if (teacher && teacher.password === password) {
        if (teacher.blocked === true) {
          setError(t(BLOCKED_MESSAGE));
          return;
        }
        setRole("teacher");
        setCurrentTeacherId(teacher.id);
        navigate("/teacher");
        return;
      }

      const student = students.find(
        (s) => s.fullName.trim().toLowerCase() === query.toLowerCase(),
      );
      if (student && student.password === password) {
        if (student.blocked === true) {
          setError(t(BLOCKED_MESSAGE));
          return;
        }
        setRole("student");
        setCurrentStudentId(student.id);
        navigate("/student");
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
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="name">{t("Name")}</Label>
              <Input
                id="name"
                placeholder={t("Enter your name")}
                value={name}
                onChange={(e) => setName(e.target.value)}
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
