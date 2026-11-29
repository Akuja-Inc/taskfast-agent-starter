export interface PendingWrite { selection: string | null; epoch: number; revision: number }
type ListView = { operator?: { orderRevision?: number }; notesRevision?: number } | null | undefined;

export function mayApplyView(applied: ListView, next: ListView): boolean {
  if (!applied) return true;
  return (next?.operator?.orderRevision ?? 0) >= (applied.operator?.orderRevision ?? 0) && (next?.notesRevision ?? 0) >= (applied.notesRevision ?? 0);
}

export function advancesView(applied: ListView, next: ListView): boolean {
  if (!applied) return true;
  const orders = (next?.operator?.orderRevision ?? 0) - (applied.operator?.orderRevision ?? 0);
  const notes = (next?.notesRevision ?? 0) - (applied.notesRevision ?? 0);
  return orders >= 0 && notes >= 0 && orders + notes > 0;
}

export function startWrite(selection: string | null, epoch: number, revision: number): PendingWrite {
  return { selection, epoch, revision };
}

export function writeIsCurrent(write: PendingWrite, selection: string | null, epoch: number): boolean {
  return write.selection === selection && write.epoch === epoch;
}

export function producedRevision(write: PendingWrite): number {
  return write.revision + 1;
}
