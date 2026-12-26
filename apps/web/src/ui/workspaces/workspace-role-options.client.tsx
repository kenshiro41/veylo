import { type WorkspaceRole } from "@veylo/shared";

export const roleLabels: Record<WorkspaceRole, string> = { viewer: "閲覧のみ", editor: "編集可" };

export function WorkspaceRoleOptions() {
  return (
    <>
      <option value="viewer">{roleLabels.viewer}</option>
      <option value="editor">{roleLabels.editor}</option>
    </>
  );
}
