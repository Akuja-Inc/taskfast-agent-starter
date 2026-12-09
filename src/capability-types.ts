// Browser-safe contracts. Credential values never occur in a view.
import type { Env } from "./core/types.js";
export type CapabilityServerConfig =
  | { command: string; args?: string[]; cwd?: string; env?: Record<string, string> }
  | { url: string; headers?: Record<string, string> };
export interface CapabilityFile { path: string; text: string }
export interface CapabilitySkill {
  name: string; description: string; enabled: boolean; files: CapabilityFile[];
  provenance?: { source: string; version: string; files: Record<string, string> };
  modifiedFiles?: string[];
}
export interface CapabilityTool {
  name: string; description: string; inputSchema: unknown; outputSchema?: unknown;
  annotations?: unknown; hash: string; blocked: boolean;
}
export interface CapabilityServer {
  name: string; config: CapabilityServerConfig; enabled: boolean;
  approved: { name: string; hash: string }[]; credentials: string[];
}
export interface CapabilityTest {
  testId: string; name: string; tools: CapabilityTool[];
  // One owner-requested sample image, set only after "generate-test".
  preview?: { mimeType: string; data: string };
}
export type CapabilityApply =
  | { state: "idle" }
  | { state: "waiting" | "applying" | "succeeded" | "cancelled"; requestId: string }
  | { state: "failed"; requestId: string; error: string };
export interface CapabilityPreset { name: "images"; config: CapabilityServerConfig }
export interface CapabilityView {
  agentDir: string; revision: string; activeRevision: string | null;
  skills: CapabilitySkill[]; servers: CapabilityServer[]; credentials: string[]; presets: CapabilityPreset[];
  activeSkills: CapabilitySkill[]; activeServers: CapabilityServer[];
  savedSkills?: CapabilitySkill[]; savedServers?: CapabilityServer[];
  credentialChanges: { name: string; change: "added" | "replaced" | "removed" }[];
  connections?: { name: string; state: "connected" | "disconnected" }[];
  skillPreview?: { previewId: string; skill: CapabilitySkill };
  pending: boolean; apply: CapabilityApply; test?: CapabilityTest;
}
// One apply, in order: stage, verify, commit. Each step refuses to run out of order.
// rollback() restores the previous files and says whether it did; it is refused after commit.
export interface CapabilityApplyHandle {
  signal: AbortSignal;
  stage(): Promise<void>;
  verify(): void;
  commit(): Promise<void>;
  rollback(cleanupFailed?: boolean): Promise<boolean>;
}
// A request body after parsing. `revision` is checked against the current one by the manager.
export type CapabilityCommand = { revision: unknown } & (
  | { action: "apply" | "cancel"; requestId: string }
  | { action: "discard" | "preview-taskfast" }
  | { action: "discard-item"; kind: unknown; name: unknown }
  | { action: "stage-skill"; files: unknown; replace: boolean; enabled: boolean }
  | { action: "taskfast-skill"; replace: boolean; enabled: boolean; previewId: string | undefined }
  | { action: "skill"; name: string; operation: unknown }
  | { action: "remove-server" | "remove-credential"; name: string }
  | { action: "test"; name: string; config: CapabilityServerConfig; secrets: unknown; consent: unknown }
  | { action: "generate-test"; name: string; config: CapabilityServerConfig; secrets: unknown; consent: unknown; testId: string; approved: unknown }
  | { action: "server"; name: string; config: CapabilityServerConfig; secrets: unknown; enabled: boolean; testId: string | undefined; approved: unknown }
);
export interface CapabilityManagerOptions {
  agentDir: string; env: Env;
  activate: (apply: CapabilityApplyHandle) => Promise<void>;
  // Set false for stopped agents; otherwise the initial actual configuration is active.
  active?: boolean;
  connections?: () => { name: string; state: "connected" | "disconnected" }[];
}
// Every command body includes revision. Server approval is a list of explicitly reviewed
// reads, never inferred from annotations: approved: [{name, hash, read: true}].
export interface CapabilityApproval { name: string; hash: string; read: true }
