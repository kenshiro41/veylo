import { VaultErrors } from "@/application/account/session-failure.client";
import { VaultAccountApproval } from "@/application/account/vault-account-approval.client";
import { VaultAccountAuth } from "@/application/account/vault-account-auth.client";
import { VaultAccountBackup } from "@/application/account/vault-account-backup.client";
import { VaultAccountKeys } from "@/application/account/vault-account-keys.client";
import { VaultAccountLogout } from "@/application/account/vault-account-logout.client";
import { VaultAccountSession } from "@/application/account/vault-account-session.client";
import { VaultAttachments } from "@/application/attachments/vault-attachments.client";
import { VaultDevices } from "@/application/devices/vault-devices.client";
import { VaultCreation } from "@/application/lifecycle/vault-creation.client";
import { VaultLifecycle } from "@/application/lifecycle/vault-lifecycle.client";
import { VaultRotation } from "@/application/lifecycle/vault-rotation.client";
import { VaultTransitions } from "@/application/lifecycle/vault-transitions.client";
import { PageCollaboration } from "@/application/pages/page-collaboration.client";
import { PageSession } from "@/application/pages/page-session.client";
import { VaultHistory } from "@/application/pages/vault-history.client";
import { VaultOffline } from "@/application/pages/vault-offline.client";
import { VaultPages } from "@/application/pages/vault-pages.client";
import { VaultReading } from "@/application/pages/vault-reading.client";
import { VaultTrash } from "@/application/pages/vault-trash.client";
import { VaultConnections } from "@/application/sync/vault-connections.client";
import { VaultSync } from "@/application/sync/vault-sync.client";
import { VaultScope } from "@/application/vault-scope.client";
import { type VaultRuntime } from "@/application/vault-state.client";
import { VaultWorkspaces } from "@/application/workspaces/vault-workspaces.client";

// Only cyclic edges are lazy. Constructors must not read these getters until an operation starts.
function createPageFeatures(
  runtime: VaultRuntime,
  getSession: () => VaultAccountSession,
  getSync: () => VaultSync,
) {
  const transition = new VaultTransitions(runtime);
  const scope = new VaultScope(runtime);
  const errors = new VaultErrors(runtime, {
    get session(): VaultAccountSession {
      return getSession();
    },
    get sync(): VaultSync {
      return getSync();
    },
  });
  const collaboration = new PageCollaboration(runtime);
  const documents = new PageSession(runtime, { errors, collaboration });
  const reading = new VaultReading(runtime, { errors, scope, transition });
  const workspaces = new VaultWorkspaces(runtime, {
    documents,
    reading,
    scope,
    get sync(): VaultSync {
      return getSync();
    },
    transition,
  });
  return { transition, scope, errors, collaboration, documents, reading, workspaces };
}

function createSessionFeatures(runtime: VaultRuntime) {
  const core = createPageFeatures(
    runtime,
    () => session,
    () => sync,
  );
  const { transition, scope, errors, documents, reading, workspaces } = core;
  const sync = new VaultSync(runtime, {
    get approval(): VaultAccountApproval {
      return approval;
    },
    errors,
    get keys(): VaultAccountKeys {
      return keys;
    },
    get lifecycle(): VaultLifecycle {
      return lifecycle;
    },
    reading,
    scope,
    get session(): VaultAccountSession {
      return session;
    },
    transition,
    workspaces,
  });
  const session = new VaultAccountSession(runtime, {
    get keys(): VaultAccountKeys {
      return keys;
    },
    get lifecycle(): VaultLifecycle {
      return lifecycle;
    },
    sync,
  });
  const keys = new VaultAccountKeys(runtime, {
    get lifecycle(): VaultLifecycle {
      return lifecycle;
    },
    session,
    sync,
    transition,
    workspaces,
  });
  const lifecycle = new VaultLifecycle(runtime, {
    documents,
    errors,
    keys,
    reading,
    scope,
    session,
    sync,
    transition,
    workspaces,
  });
  const auth = new VaultAccountAuth(runtime, {
    keys,
    lifecycle,
    session,
    sync,
    transition,
  });
  const approval = new VaultAccountApproval(runtime, {
    auth,
    keys,
    lifecycle,
    session,
    sync,
    transition,
  });
  return { ...core, sync, session, keys, lifecycle, auth, approval };
}

export function createVaultFeatures(runtime: VaultRuntime) {
  const base = createSessionFeatures(runtime);
  const {
    transition,
    scope,
    errors,
    documents,
    reading,
    workspaces,
    sync,
    session,
    keys,
    lifecycle,
    approval,
  } = base;
  const creation = new VaultCreation(runtime, { keys, reading, sync, transition, workspaces });
  const rotation = new VaultRotation(
    runtime,
    { documents, keys, reading, sync, transition, workspaces },
    lifecycle.lockVault,
  );
  const logout = new VaultAccountLogout(
    runtime,
    { documents, sync, transition },
    session.clearPendingPasskey,
  );
  const attachments = new VaultAttachments(runtime, {
    scope,
    transition,
    workspaces,
  });
  const backup = new VaultAccountBackup(runtime, {
    attachments,
    documents,
    keys,
    reading,
    sync,
    transition,
    workspaces,
  });
  const devices = new VaultDevices(runtime, { lifecycle, session, sync, transition });
  const content = { documents, reading, scope, sync, transition };
  const pages = new VaultPages(runtime, { ...content, errors });
  const history = new VaultHistory(runtime, content);
  const offline = new VaultOffline(runtime, { attachments, reading, scope, sync, transition });
  const trash = new VaultTrash(runtime, content);
  const connections = new VaultConnections(runtime, {
    approval,
    collaboration: base.collaboration,
    errors,
    session,
    sync,
  });
  return {
    ...base,
    creation,
    rotation,
    logout,
    backup,
    devices,
    pages,
    history,
    attachments,
    offline,
    trash,
    connections,
  };
}
