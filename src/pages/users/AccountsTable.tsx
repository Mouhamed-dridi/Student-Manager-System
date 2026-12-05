import { Trash2 } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

export interface AccountsTableRow {
  id: string;
  fullName: string;
  email?: string;
  /** Program, specialty or operator role — shown under `detailHeader`. */
  detail?: string;
  blocked?: boolean;
}

interface AccountsTableProps {
  rows: AccountsTableRow[];
  emptyRowMessage: string;
  detailHeader?: string;
  onToggleBlock: (id: string) => void;
  /** Omitted for operators, who reset their password by email instead. */
  onResetRequest?: (row: AccountsTableRow) => void;
  onDelete: (id: string) => void;
  /** Extra sentence in the delete confirmation (e.g. the auth-user caveat). */
  deleteNote?: string;
}

function statusBadge(blocked?: boolean) {
  if (blocked) {
    return (
      <span className="inline-flex items-center rounded-full border border-red-500/30 bg-red-500/10 px-2 py-0.5 text-xs font-medium text-red-700 dark:text-red-400">
        Blocked
      </span>
    );
  }
  return (
    <span className="inline-flex items-center rounded-full border border-green-500/30 bg-green-500/10 px-2 py-0.5 text-xs font-medium text-green-700 dark:text-green-400">
      Active
    </span>
  );
}

export default function AccountsTable({
  rows,
  emptyRowMessage,
  detailHeader = "Program",
  onToggleBlock,
  onResetRequest,
  onDelete,
  deleteNote,
}: AccountsTableProps) {
  return (
    <div className="overflow-hidden rounded-lg ring-1 ring-foreground/10">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Full Name</TableHead>
            <TableHead>Email</TableHead>
            <TableHead>{detailHeader}</TableHead>
            <TableHead>Status</TableHead>
            <TableHead className="text-right">Actions</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.length === 0 ? (
            <TableRow>
              <TableCell
                colSpan={5}
                className="py-6 text-center text-sm text-muted-foreground"
              >
                {emptyRowMessage}
              </TableCell>
            </TableRow>
          ) : (
            rows.map((row) => (
              <TableRow key={row.id}>
                <TableCell className="font-medium">{row.fullName}</TableCell>
                <TableCell className="text-muted-foreground">
                  {row.email || "—"}
                </TableCell>
                <TableCell>{row.detail || "—"}</TableCell>
                <TableCell>{statusBadge(row.blocked)}</TableCell>
                <TableCell>
                  <span className="flex items-center justify-end gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => onToggleBlock(row.id)}
                    >
                      {row.blocked ? "Unblock" : "Block"}
                    </Button>
                    {onResetRequest && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => onResetRequest(row)}
                      >
                        Reset Password
                      </Button>
                    )}
                    <AlertDialog>
                      <AlertDialogTrigger
                        render={
                          <Button variant="ghost" size="icon-sm">
                            <Trash2 className="h-4 w-4 text-destructive" />
                            <span className="sr-only">Delete account</span>
                          </Button>
                        }
                      />
                      <AlertDialogContent>
                        <AlertDialogHeader>
                          <AlertDialogTitle>Delete account?</AlertDialogTitle>
                          <AlertDialogDescription>
                            This removes {row.fullName}'s login access. The
                            underlying record stays and can be given a new
                            account later.
                            {deleteNote ? ` ${deleteNote}` : ""}
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogCancel>Cancel</AlertDialogCancel>
                          <AlertDialogAction onClick={() => onDelete(row.id)}>
                            Delete Account
                          </AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                  </span>
                </TableCell>
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>
    </div>
  );
}
