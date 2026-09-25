export declare const REGISTRY_FILE: string;
export declare const AGENTS_DIR: string;
export interface ForeignVaultDecision {
  allowed: boolean;
  reason?: string;
}
export declare function checkForeignVault(vaultRoot: string, realVaultRoot: string): ForeignVaultDecision;
