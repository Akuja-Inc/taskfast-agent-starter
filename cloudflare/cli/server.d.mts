export function valid(body: unknown): boolean;
export function timeoutFor(args: string[]): number;
export function run(body: { args: string[]; config: string }, bin?: string): Promise<{ stdout: string; stderr: string; failure?: string }>;
