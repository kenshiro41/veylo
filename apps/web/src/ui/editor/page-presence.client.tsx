import { commentWorkspace } from "@/application/pages/comment-access.client";
import { usePagePresence, useVault } from "@/application/vault.client";
import { MemberAvatar } from "@/ui/primitives/member-avatar.client";
import styles from "./page-presence.module.css";

const MAX_VISIBLE_COLLABORATORS = 4;

export function PagePresence({ pageId }: { pageId: string }) {
  const workspace = useVault(commentWorkspace);
  const { collaborators, hasRemotePeers } = usePagePresence(pageId);
  if (!workspace || !hasRemotePeers) return null;
  const visible = collaborators.slice(0, MAX_VISIBLE_COLLABORATORS);
  const extraCount = collaborators.length - visible.length;
  const allNames = collaborators.map((entry) => entry.displayName).join("、");
  return (
    <ul className={styles.list} aria-label="閲覧中のメンバー" data-testid="page-presence">
      {visible.map((member) => (
        <li
          key={member.userId}
          className={styles.item}
          title={member.displayName}
          data-testid="page-presence-member"
        >
          <MemberAvatar
            seed={member.userId}
            displayName={member.displayName}
            avatarUrl={member.avatarUrl}
            size="sm"
          />
          <span className={styles.dot} data-collaborator-color={member.color} aria-hidden="true" />
          <span className={styles.name}>{member.displayName}</span>
        </li>
      ))}
      {extraCount > 0 && (
        <li className={styles.overflow} title={allNames}>
          +{extraCount}
        </li>
      )}
    </ul>
  );
}
