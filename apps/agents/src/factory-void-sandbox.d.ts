/** What this app uses of `apps/factory/src/void-sandbox.ts`, for the type checker only. */
export interface VoidSandboxes {
  getSandbox: (
    id: string,
    options: { enableInternet?: boolean; inactivityTimeoutMs?: number; snapshot?: string },
  ) => Promise<unknown>;
  deleteSnapshot: (id: string) => Promise<void>;
}

export declare function useVoidSandboxes(sandboxes: VoidSandboxes): void;
