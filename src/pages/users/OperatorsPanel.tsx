import { useCallback, useEffect, useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { DataError, DataLoading } from "@/components/DataState";
import {
  deleteOperator,
  errorMessage,
  hasOperatorsTable,
  listOperators,
  saveOperator,
  setOperatorBlocked,
  type OperatorRecord,
} from "@/lib/api";
import { useRefetchOnFocus } from "@/hooks/useRefetchOnFocus";
import AccountsTable, { type AccountsTableRow } from "./AccountsTable";
import AddOperatorDialog from "./AddOperatorDialog";

const ROLE_LABELS: Record<OperatorRecord["role"], string> = {
  admin: "Admin",
  operator: "Operator",
};

function toRows(records: OperatorRecord[]): AccountsTableRow[] {
  return records.map((operator) => ({
    id: operator.id,
    fullName: operator.fullName || "(unnamed)",
    email: operator.email,
    detail: ROLE_LABELS[operator.role],
    blocked: operator.blocked,
  }));
}

/**
 * Operators tab (`VITE_AUTH_MODE=auth` only). Operator rows are persisted to
 * public.operators; the Supabase Auth user is created by hand with the same
 * email, which `current_actor()` uses to link the two on first sign-in.
 */
export default function OperatorsPanel() {
  const [operators, setOperators] = useState<OperatorRecord[] | null>(null);
  const [missingTable, setMissingTable] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setError(null);
      if (!(await hasOperatorsTable())) {
        setMissingTable(true);
        setOperators([]);
        return;
      }
      setMissingTable(false);
      setOperators(await listOperators());
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    hasOperatorsTable()
      .then(async (available) => {
        if (cancelled) return;
        if (!available) {
          setMissingTable(true);
          setOperators([]);
          return;
        }
        const rows = await listOperators();
        if (!cancelled) setOperators(rows);
      })
      .catch((err) => {
        if (!cancelled) setError(errorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useRefetchOnFocus(refresh);

  if (operators === null && !error) {
    return <DataLoading label="Loading operators…" />;
  }

  return (
    <div className="space-y-3">
      {error && <DataError message={error} />}

      {missingTable ? (
        <Card className="max-w-2xl">
          <CardContent className="space-y-2 py-6">
            <p className="text-sm font-medium">The operators table is missing.</p>
            <p className="text-sm text-muted-foreground">
              Run <code>supabase/operators-auth-migration.sql</code> in the
              Supabase SQL Editor, then reload.
            </p>
          </CardContent>
        </Card>
      ) : (
        <>
          <div className="flex items-center justify-between gap-3">
            <p className="text-sm text-muted-foreground">
              {operators?.length ?? 0} operator
              {(operators?.length ?? 0) === 1 ? "" : "s"}
            </p>
            <Button onClick={() => setAddOpen(true)}>
              <Plus className="h-4 w-4" />
              Add operator
            </Button>
          </div>

          <AccountsTable
            rows={toRows(operators ?? [])}
            emptyRowMessage="No operators yet."
            detailHeader="Role"
            onToggleBlock={async (id) => {
              try {
                setError(null);
                const current = operators?.find((o) => o.id === id);
                await setOperatorBlocked(id, !(current?.blocked === true));
                await refresh();
              } catch (err) {
                setError(errorMessage(err));
              }
            }}
            onDelete={async (id) => {
              try {
                setError(null);
                await deleteOperator(id);
                await refresh();
              } catch (err) {
                setError(errorMessage(err));
              }
            }}
          />
        </>
      )}

      {addOpen && (
        <AddOperatorDialog
          onSubmit={async (draft) => {
            await saveOperator(draft);
            await refresh();
          }}
          onClose={() => setAddOpen(false)}
        />
      )}
    </div>
  );
}
