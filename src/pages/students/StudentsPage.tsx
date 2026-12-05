import { useCallback, useEffect, useRef, useState } from "react";
import { Download, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import {
  SegmentedTabsList,
  SegmentedTabsTrigger,
} from "@/components/ui/segmented-tabs";
import { DataError, DataLoading } from "@/components/DataState";
import {
  errorMessage,
  importStudentRecords,
  insertStudents,
  listStudents,
  softDeleteStudents,
  subscribeToTable,
} from "@/lib/api";
import { useRefetchOnFocus } from "@/hooks/useRefetchOnFocus";
import { useNestedView } from "@/hooks/viewHistory";
import StudentProfilePage from "@/components/StudentProfilePage";
import { generatePassword } from "@/pages/users/userAccounts";
import StudentForm, { type Student } from "./StudentForm";
import { parseStudentFile, type ImportResult } from "./importStudents";
import { exportStudents } from "./exportStudents";
import StudentImportPreview from "./StudentImportPreview";
import StudentListView from "./StudentListView";
import { useT } from "@/lib/i18n";

export default function StudentsPage() {
  const t = useT();
  const [students, setStudents] = useState<Student[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState("list");
  // The student whose full-page profile replaces the list (null = closed).
  // `edit` opens the profile's edit sheet straight away (row edit action).
  const [profile, setProfile] = useState<{
    student: Student;
    edit?: boolean;
  } | null>(null);
  const [pendingImport, setPendingImport] = useState<ImportResult | null>(null);
  const [importSummary, setImportSummary] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async () => {
    try {
      setStudents(await listStudents());
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    listStudents()
      .then(setStudents)
      .catch((err) => setError(errorMessage(err)));
  }, []);

  // Live updates: students added/edited/removed in another browser
  // (e.g. by the operator) appear here without a manual refresh.
  useEffect(
    () => subscribeToTable("students", () => void refresh()),
    [refresh],
  );

  // Quiet fallback: refetch once if the tab regains focus after a while, in
  // case the realtime connection dropped while it was in the background.
  useRefetchOnFocus(refresh);

  // The profile is a sub-page of Students: registering it with the shared
  // history stack makes the header back arrow return to the list exactly like
  // the page's own "Back to students" button.
  useNestedView(
    profile !== null,
    "student-profile",
    t("Student profile"),
    () => setProfile(null),
  );

  // The tab form only creates students now; edits live in the profile sheet.
  const handleSave = async (student: Student) => {
    try {
      setError(null);
      await insertStudents([student]);
      await refresh();
    } catch (err) {
      setError(errorMessage(err));
    }
    setActiveTab("list");
    setImportSummary(null);
  };

  const handleDelete = async (id: string) => {
    try {
      setError(null);
      await softDeleteStudents([id]);
      await refresh();
    } catch (err) {
      setError(errorMessage(err));
    }
    setImportSummary(null);
  };

  const handleDeleteMany = async (ids: string[]) => {
    try {
      setError(null);
      await softDeleteStudents(ids);
      await refresh();
    } catch (err) {
      setError(errorMessage(err));
    }
    setImportSummary(null);
  };

  // The row's edit action opens the profile with its edit sheet already up,
  // replacing the old full-page edit form.
  const handleEdit = (student: Student) => {
    setProfile({ student, edit: true });
    setImportSummary(null);
  };

  const handleAddNew = () => {
    setActiveTab("add");
    setImportSummary(null);
  };

  const handleFileChange = async (
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const result = await parseStudentFile(file);
    if (result.students.length === 0) {
      setPendingImport(null);
      setActiveTab("list");
      setImportSummary(t("No valid rows found in the selected file."));
      return;
    }
    setPendingImport(result);
    setActiveTab("import");
  };

  const handleConfirmImport = async () => {
    if (!pendingImport) return;
    const { students: imported, skipped: invalid } = pendingImport;
    // The batch gets one fresh temporary password, shown in the summary below
    // so the operator can hand it out. The import writer only touches profile
    // fields on existing records, so updates never overwrite a real password.
    const batchPassword = generatePassword();
    const withLogins = imported.map((s) => ({
      ...s,
      password: batchPassword,
    }));
    try {
      setError(null);
      const summary = await importStudentRecords(withLogins, students ?? []);
      await refresh();

      const parts: string[] = [
        summary.added === 1
          ? t("Imported 1 student")
          : t("Imported {count} students", { count: summary.added }),
      ];
      if (summary.updated > 0) {
        parts.push(
          summary.updated === 1
            ? t("updated 1 existing record")
            : t("updated {count} existing records", {
                count: summary.updated,
              }),
        );
      }
      if (summary.skipped > 0) {
        parts.push(
          summary.skipped === 1
            ? t("skipped 1 duplicate")
            : t("skipped {count} duplicates", { count: summary.skipped }),
        );
      }
      if (invalid > 0) {
        parts.push(
          invalid === 1
            ? t("skipped 1 row with missing or invalid data")
            : t("skipped {count} rows with missing or invalid data", {
                count: invalid,
              }),
        );
      }
      parts.push(
        t("Temporary login password: {password}", {
          password: batchPassword,
        }),
      );
      setImportSummary(parts.join(", ") + ".");
    } catch (err) {
      setError(errorMessage(err));
    }
    setPendingImport(null);
    setActiveTab("list");
  };

  const handleCancelImport = () => {
    setPendingImport(null);
    setActiveTab("list");
  };

  // Realtime refreshes replace the `students` rows: resolve the open profile by
  // id so the page always shows the latest record. The captured object is the
  // fallback for the frame where the row is gone (e.g. just soft-deleted).
  const profileStudent = profile
    ? students?.find((s) => s.id === profile.student.id) ?? profile.student
    : null;

  if (profileStudent) {
    return (
      <StudentProfilePage
        student={profileStudent}
        initialEditOpen={profile?.edit}
        onBack={() => setProfile(null)}
        // Saved in the sheet: refetch so the list row matches, without
        // closing the profile.
        onEdit={() => void refresh()}
      />
    );
  }

  return (
    <div>
      <Tabs
        value={activeTab}
        onValueChange={(v) => {
          setActiveTab(v);
          setPendingImport(null);
        }}
      >
        <div className="flex items-center justify-between">
          <h2 className="text-2xl font-semibold">{t("Students")}</h2>
          <div className="flex items-center gap-2">
            <SegmentedTabsList>
              <SegmentedTabsTrigger value="list">{t("Student List")}</SegmentedTabsTrigger>
              <SegmentedTabsTrigger value="add" onClick={handleAddNew}>
                {t("Add Student")}
              </SegmentedTabsTrigger>
            </SegmentedTabsList>
            <Button
              variant="outline"
              onClick={() => fileInputRef.current?.click()}
              className="border-zinc-200 bg-zinc-100/80 text-zinc-700 hover:bg-zinc-200/80 hover:text-zinc-900 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:hover:text-white"
            >
              <Upload className="h-4 w-4" />
              {t("Import Excel")}
            </Button>
            <Button
              variant="outline"
              onClick={() => {
                if (students && students.length > 0) exportStudents(students);
              }}
              disabled={!students || students.length === 0}
              className="border-zinc-200 bg-zinc-100/80 text-zinc-700 hover:bg-zinc-200/80 hover:text-zinc-900 disabled:opacity-50 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:hover:text-white"
            >
              <Download className="h-4 w-4" />
              {t("Export Excel")}
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".xlsx,.csv"
              className="hidden"
              onChange={handleFileChange}
            />
          </div>
        </div>

        <TabsContent value="list" className="mt-4 space-y-3">
          {error && <DataError message={error} />}
          {importSummary && (
            <p className="rounded-md border bg-muted/50 px-3 py-2 text-sm">
              {importSummary}
            </p>
          )}
          {students === null ? (
            <DataLoading label={t("Loading students…")} />
          ) : (
            <StudentListView
              students={students}
              onOpenProfile={(student) => setProfile({ student })}
              onEdit={handleEdit}
              onDelete={handleDelete}
              onDeleteMany={handleDeleteMany}
            />
          )}
        </TabsContent>

        <TabsContent value="add" className="mt-4">
          {error && <DataError message={error} />}
          <StudentForm
            key="new"
            onSave={handleSave}
            onCancel={() => setActiveTab("list")}
          />
        </TabsContent>

        <TabsContent value="import" className="mt-4">
          {pendingImport && (
            <StudentImportPreview
              rows={pendingImport.students}
              skipped={pendingImport.skipped}
              onConfirm={handleConfirmImport}
              onCancel={handleCancelImport}
            />
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
