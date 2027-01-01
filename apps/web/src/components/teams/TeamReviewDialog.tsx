import { useRef, useState } from "react";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import type { MembershipReviewCopy } from "./teamMembershipReview";

/**
 * Confirms one membership change. Focus starts on the safe choice. After a
 * failed confirm the change may still be in progress, so the only way forward
 * is a refresh, never a retry against the same snapshot.
 */
export function TeamReviewDialog({
  copy,
  busy,
  error,
  onDismiss,
  onConfirm,
  onRefresh,
}: {
  copy: MembershipReviewCopy | null;
  busy: boolean;
  error: string | null;
  onDismiss: () => void;
  onConfirm: () => void;
  onRefresh: (() => void) | null;
}) {
  const dismissRef = useRef<HTMLButtonElement>(null);
  // Keep the last wording on screen while the dialog animates closed.
  const [shown, setShown] = useState(copy);
  if (copy && copy !== shown) setShown(copy);
  return (
    <AlertDialog
      open={copy !== null}
      onOpenChange={(open) => {
        if (!open && !busy) onDismiss();
      }}
    >
      {shown ? (
        <AlertDialogPopup initialFocus={dismissRef}>
          <AlertDialogHeader>
            <AlertDialogTitle>{shown.title}</AlertDialogTitle>
            <AlertDialogDescription>{shown.description}</AlertDialogDescription>
          </AlertDialogHeader>
          {error ? (
            <p role="alert" className="px-6 pb-4 text-sm text-destructive">
              {error}
            </p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogClose
              ref={dismissRef}
              disabled={busy}
              render={<Button variant="outline" />}
            >
              {shown.dismiss}
            </AlertDialogClose>
            {onRefresh ? (
              <Button disabled={busy} onClick={onRefresh}>
                Refresh team
              </Button>
            ) : (
              <Button
                variant={shown.destructive ? "destructive" : "default"}
                disabled={busy}
                onClick={onConfirm}
              >
                {busy ? shown.working : shown.confirm}
              </Button>
            )}
          </AlertDialogFooter>
        </AlertDialogPopup>
      ) : null}
    </AlertDialog>
  );
}
