export interface PendingWrite { selection: string | null; epoch: number; kind: "orders" | "notes"; index: number; expect: string; revision: number }
type ListView = { operator?: { orderRevision?: number }; notesRevision?: number } | null | undefined;

export function mayApplyView(applied: ListView, next: ListView): boolean {
  if (!applied) return true;
  return (next?.operator?.orderRevision ?? 0) >= (applied.operator?.orderRevision ?? 0) && (next?.notesRevision ?? 0) >= (applied.notesRevision ?? 0);
}

export function startWrite(selection: string | null, epoch: number, kind: "orders" | "notes", index: number, expect: string, revision: number): PendingWrite {
  return { selection, epoch, kind, index, expect, revision };
}

export function writeIsCurrent(write: PendingWrite, selection: string | null, epoch: number): boolean {
  return write.selection === selection && write.epoch === epoch;
}

export function producedRevision(write: PendingWrite): number {
  return write.revision + 1;
}
