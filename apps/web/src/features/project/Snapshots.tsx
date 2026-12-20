import { useQuery, useQueryClient } from "@tanstack/react-query";
import { History } from "lucide-react";
import { useState } from "react";
import { del, get, post } from "../../api/client.ts";
import { qk, useAction } from "../../api/hooks.ts";
import { ConfirmDialog, EmptyState, ErrorBox, Modal, Spinner } from "../../components/ui.tsx";

import { useProject } from "./ProjectLayout.tsx";

type Group = {
  id: string;
  label: string;
  reason: string;
  createdAt: string;
  chapters: { chapterId: string; title: string; pageCount: number; panelCount: number }[];
};

export function SnapshotsButton({ projectId, chapterId }: { projectId: string; chapterId?: string }) {
  const [open, setOpen] = useState(false);
  const [label, setLabel] = useState("");
  const [restoring, setRestoring] = useState<Group | null>(null);
  const [deleting, setDeleting] = useState<Group | null>(null);
  const qc = useQueryClient();
  const role = useProject().data?.role;
  const canEdit = role === "owner" || role === "editor";
  const canManage = role === "owner" || role === "admin";
  const key = ["snapshots", projectId];
  const history = useQuery({
    queryKey: key,
    queryFn: () => get<{ groups: Group[] }>(`/projects/${projectId}/snapshots`),
    enabled: open,
  });
  const save = useAction(
    () =>
      post(chapterId ? `/chapters/${chapterId}/snapshots` : `/projects/${projectId}/snapshots`, {
        label: label.trim() || "Saved production",
      }),
    { invalidate: [key], success: "Snapshot saved", onSuccess: () => setLabel("") },
  );
  const restore = useAction(
    (id: string) => post<{ restored: { chapterId: string }[] }>(`/projects/${projectId}/snapshots/${id}/restore`),
    {
      invalidate: [
        key,
        qk.project(projectId),
        qk.chapters(projectId),
        qk.generations(projectId),
        ["page"],
        ["chapter"],
        ["narration"],
      ],
      success: "Production restored; the previous state was saved as a snapshot",
      onSuccess: () => {
        setRestoring(null);
        qc.invalidateQueries({ queryKey: ["video-preview"] });
      },
    },
  );
  const remove = useAction((id: string) => del(`/projects/${projectId}/snapshots/${id}`), {
    invalidate: [key],
    success: "Snapshot deleted",
    onSuccess: () => setDeleting(null),
  });
  const groups =
    history.data?.groups.filter((g) => !chapterId || g.chapters.some((c) => c.chapterId === chapterId)) ?? [];
  return (
    <>
      <button type="button" className="btn-secondary" onClick={() => setOpen(true)}>
        <History className="size-4" /> Snapshots
      </button>
      <Modal open={open} onClose={() => setOpen(false)} title="Production snapshots" wide>
        <p className="mb-4 text-sm text-muted">
          Re-planning and bulk generation save the current production automatically. Restore an operation after its jobs
          finish or are cancelled.
        </p>
        {canEdit && (
          <div className="mb-4 flex gap-2">
            <input
              className="input flex-1"
              aria-label="Snapshot name"
              placeholder="Snapshot name"
              value={label}
              maxLength={160}
              onChange={(e) => setLabel(e.target.value)}
            />
            <button type="button" className="btn-primary" disabled={save.isPending} onClick={() => save.mutate()}>
              {save.isPending ? "Saving…" : chapterId ? "Save chapter" : "Save project"}
            </button>
          </div>
        )}
        {save.error && <ErrorBox error={save.error} />}
        {history.isLoading && <Spinner />}
        {history.error && <ErrorBox error={history.error} />}
        {!history.isLoading && !groups.length && (
          <EmptyState title="No snapshots yet">Save your current production before making changes.</EmptyState>
        )}
        <div className="space-y-2">
          {groups.map((group) => (
            <div key={group.id} className="card flex items-center justify-between gap-4 p-3">
              <div>
                <p className="font-medium">{group.label}</p>
                <p className="text-xs text-muted">
                  {new Date(group.createdAt).toLocaleString()} · {group.chapters.length} chapters ·{" "}
                  {group.chapters.reduce((n, c) => n + c.pageCount, 0)} pages ·{" "}
                  {group.chapters.reduce((n, c) => n + c.panelCount, 0)} panels
                </p>
                <p className="text-xs text-muted">{group.chapters.map((c) => c.title).join(", ")}</p>
              </div>
              <div className="flex shrink-0 gap-2">
                <button type="button" className="btn-secondary" disabled={!canEdit} onClick={() => setRestoring(group)}>
                  Restore
                </button>
                {canManage && (
                  <button type="button" className="btn-ghost" onClick={() => setDeleting(group)}>
                    Delete
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      </Modal>
      <ConfirmDialog
        open={Boolean(restoring)}
        title="Restore production snapshot?"
        confirmLabel="Restore"
        busy={restore.isPending}
        onClose={() => setRestoring(null)}
        onConfirm={() => restoring && restore.mutate(restoring.id)}
      >
        This restores all {restoring?.chapters.length} chapters in “{restoring?.label}”, including artwork, lettering,
        narration and comments. Your current production is saved first so this can be undone. A chapter with approved or
        locked pages or panels cannot be restored until they are unlocked.
        {restore.error && <ErrorBox error={restore.error} />}
      </ConfirmDialog>
      <ConfirmDialog
        open={Boolean(deleting)}
        title="Delete snapshot?"
        danger
        confirmLabel="Delete snapshot"
        busy={remove.isPending}
        onClose={() => setDeleting(null)}
        onConfirm={() => deleting && remove.mutate(deleting.id)}
      >
        “{deleting?.label}” will no longer be restorable. Its unused artwork and audio become eligible for your storage
        cleanup policy.
        {remove.error && <ErrorBox error={remove.error} />}
      </ConfirmDialog>
    </>
  );
}
