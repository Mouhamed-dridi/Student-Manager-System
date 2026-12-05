import { useCallback, useEffect, useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Tabs } from "@/components/ui/tabs";
import {
  SegmentedTabsList,
  SegmentedTabsTrigger,
} from "@/components/ui/segmented-tabs";
import { DataError, DataLoading } from "@/components/DataState";
import {
  errorMessage,
  getBlocked,
  listStudentAccounts,
  listTeacherAccounts,
  subscribeToTable,
  updateAccount,
} from "@/lib/api";
import type { AccountInfo } from "@/lib/api";
import { isAuthMode, requestPasswordReset } from "@/lib/auth";
import { useRefetchOnFocus } from "@/hooks/useRefetchOnFocus";
import type { AccountKind } from "./userAccounts";
import { generatePassword } from "./userAccounts";
import AccountsTable, { type AccountsTableRow } from "./AccountsTable";
import ResetPasswordDialog from "./ResetPasswordDialog";
import OperatorsPanel from "./OperatorsPanel";

type AccountTab = AccountKind | "operators";

function toRows(records: AccountInfo[]): AccountsTableRow[] {
  return records
    .filter((r) => r.hasAccount)
    .map((r) => ({
      id: r.id,
      fullName: r.fullName ?? "(unnamed)",
      email: r.email,
      detail: r.program || r.specialty || "",
      blocked: r.blocked,
    }));
}

export default function UserManagementPage() {
  const [students, setStudents] = useState<AccountInfo[] | null>(null);
  const [teachers, setTeachers] = useState<AccountInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [tab, setTab] = useState<AccountTab>("students");
  const [query, setQuery] = useState("");
  const [resetTarget, setResetTarget] = useState<{
    kind: AccountKind;
    id: string;
    fullName: string;
    /** Generated once when the dialog opens, so re-renders keep the value. */
    password: string;
  } | null>(null);

  const refresh = useCallback(async () => {
    try {
      setError(null);
      const [nextStudents, nextTeachers] = await Promise.all([
        listStudentAccounts(),
        listTeacherAccounts(),
      ]);
      setStudents(nextStudents);
      setTeachers(nextTeachers);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    Promise.all([listStudentAccounts(), listTeacherAccounts()])
      .then(([nextStudents, nextTeachers]) => {
        if (cancelled) return;
        setStudents(nextStudents);
        setTeachers(nextTeachers);
      })
      .catch((err) => {
        if (!cancelled) setError(errorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Live updates: account/people changes made anywhere (another browser,
  // another tab) appear here without a manual refresh. Worksheets with both
  // tables subscribed each refetch both lists so the tabs stay in sync.
  useEffect(
    () => subscribeToTable("students", () => void refresh()),
    [refresh],
  );
  useEffect(
    () => subscribeToTable("teachers", () => void refresh()),
    [refresh],
  );

  // Quiet fallback: refetch once if the tab regains focus after a while, in
  // case the realtime connection dropped while it was in the background.
  useRefetchOnFocus(refresh);

  const kind: AccountKind = tab === "operators" ? "students" : tab;
  const records = kind === "students" ? students ?? [] : teachers ?? [];
  const accounts = toRows(records);

  const normalizedQuery = query.trim().toLowerCase();
  const visible = normalizedQuery
    ? accounts.filter((r) => r.fullName.toLowerCase().includes(normalizedQuery))
    : accounts;

  const handleResetRequest = async (row: AccountsTableRow) => {
    if (!isAuthMode) {
      setResetTarget({
        kind,
        id: row.id,
        fullName: row.fullName,
        password: generatePassword(),
      });
      return;
    }
    if (!row.email) {
      setError("This account has no email address to send a reset link to.");
      return;
    }
    try {
      setError(null);
      await requestPasswordReset(row.email);
      setNotice(`Password reset link sent to ${row.email}.`);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-2xl font-semibold">User Management</h2>
        {tab !== "operators" && (
          <Input
            placeholder="Search by name…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="w-56"
          />
        )}
      </div>

      <Tabs
        value={tab}
        onValueChange={(value) => {
          setTab(value as AccountTab);
          setError(null);
          setNotice(null);
        }}
        className="mt-4"
      >
        <SegmentedTabsList>
          <SegmentedTabsTrigger value="students">Students</SegmentedTabsTrigger>
          <SegmentedTabsTrigger value="teachers">Teachers</SegmentedTabsTrigger>
          {isAuthMode && (
            <SegmentedTabsTrigger value="operators">
              Operators
            </SegmentedTabsTrigger>
          )}
        </SegmentedTabsList>
      </Tabs>

      {notice && (
        <p
          role="status"
          className="mt-4 rounded-md border border-border bg-muted px-3 py-2 text-sm text-muted-foreground"
        >
          {notice}
        </p>
      )}

      <div className="mt-4 space-y-3">
        {error && <DataError message={error} />}

        {tab === "operators" ? (
          <OperatorsPanel />
        ) : students === null || teachers === null ? (
          <DataLoading label="Loading accounts…" />
        ) : accounts.length === 0 ? (
          <Card className="max-w-xl">
            <CardContent className="py-8 text-center">
              <p className="text-sm font-medium">
                No {kind === "students" ? "student" : "teacher"} accounts yet
              </p>
              <p className="mt-1 text-sm text-muted-foreground">
                Accounts created elsewhere appear here.
              </p>
            </CardContent>
          </Card>
        ) : (
          <AccountsTable
            rows={visible}
            emptyRowMessage={`No accounts match “${query}”.`}
            detailHeader={kind === "students" ? "Program" : "Specialty"}
            deleteNote={
              isAuthMode
                ? "Also delete the matching user in Supabase Dashboard → Authentication to revoke sign-in."
                : undefined
            }
            onToggleBlock={async (id) => {
              try {
                setError(null);
                // Flip whatever the database currently stores.
                await updateAccount(kind, id, {
                  blocked: !(await getBlocked(kind, id)),
                });
                await refresh();
              } catch (err) {
                setError(errorMessage(err));
              }
            }}
            onResetRequest={handleResetRequest}
            onDelete={async (id) => {
              try {
                setError(null);
                // Removes legacy login access only — the rest of the record
                // stays, and the cleared password is never refilled.
                await updateAccount(kind, id, {
                  password: null,
                  blocked: null,
                });
                await refresh();
              } catch (err) {
                setError(errorMessage(err));
              }
            }}
          />
        )}
      </div>

      {resetTarget && (
        <ResetPasswordDialog
          fullName={resetTarget.fullName}
          initialPassword={resetTarget.password}
          onSubmit={async (password) => {
            await updateAccount(resetTarget.kind, resetTarget.id, { password });
            await refresh();
          }}
          onClose={() => {
            setResetTarget(null);
            refresh();
          }}
        />
      )}
    </div>
  );
}
