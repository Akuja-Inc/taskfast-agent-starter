export const MIN_AGE_HOURS: number;
export function lockedVersions(text: string, skipped?: string[]): Map<string, string>;
export function added(head: Map<string, string>, base: Map<string, string>): string[];
export function checkRegistry(ids: string[], head: Map<string, string>, packument: (name: string) => Promise<{ time?: Record<string, string>; versions?: Record<string, { dist?: { integrity?: string } }> }>, now?: number, hours?: number): Promise<{ young: string[]; mismatched: string[] }>;
