export const MIN_AGE_HOURS: number;
export function lockedVersions(text: string, skipped?: string[]): Set<string>;
export function added(head: Set<string>, base: Set<string>): string[];
export function tooYoung(ids: string[], packument: (name: string) => Promise<{ time?: Record<string, string> }>, now?: number, hours?: number): Promise<string[]>;
