import {createVaultFeatures} from "@/application/vault-features.client";
import {VaultRuntime} from "@/application/vault-state.client";
export function buildActions(){const runtime=new VaultRuntime();return {runtime, actions:createVaultFeatures(runtime)};}
