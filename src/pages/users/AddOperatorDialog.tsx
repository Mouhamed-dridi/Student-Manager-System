import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export type OperatorRole = "admin" | "operator";

export interface OperatorDraft {
  fullName: string;
  email: string;
  role: OperatorRole;
}

const ROLE_ITEMS: { value: OperatorRole; label: string }[] = [
  { value: "operator", label: "Operator" },
  { value: "admin", label: "Admin" },
];

interface AddOperatorDialogProps {
  onSubmit: (draft: OperatorDraft) => Promise<void>;
  onClose: () => void;
}

/**
 * Creates an operator row. The Supabase Auth user is provisioned by hand in
 * Dashboard -> Authentication -> Users with the same email; `current_actor()`
 * links it on first sign-in, so no service-role key ever reaches the browser.
 */
export default function AddOperatorDialog({
  onSubmit,
  onClose,
}: AddOperatorDialogProps) {
  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<OperatorRole>("operator");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const handleCreate = async () => {
    if (!fullName.trim() || !email.trim()) return;
    setBusy(true);
    setError("");
    try {
      await onSubmit({ fullName, email, role });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add operator</DialogTitle>
          <DialogDescription>
            Record the operator here, then create their sign-in in Supabase
            Dashboard → Authentication → Users with this exact email. They can
            sign in as soon as the account exists.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="space-y-2">
            <Label htmlFor="operator-name">Full name</Label>
            <Input
              id="operator-name"
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              required
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="operator-email">Email</Label>
            <Input
              id="operator-email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
            />
          </div>
          <div className="space-y-2">
            <Label>Role</Label>
            <Select
              value={role}
              onValueChange={(value) =>
                setRole(value === "admin" ? "admin" : "operator")
              }
              items={ROLE_ITEMS}
            >
              <SelectTrigger className="w-full">
                <SelectValue placeholder="Select a role" />
              </SelectTrigger>
              <SelectContent>
                {ROLE_ITEMS.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {error && <p className="text-sm text-destructive">{error}</p>}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={handleCreate} disabled={busy}>
            {busy ? "Saving…" : "Add operator"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
