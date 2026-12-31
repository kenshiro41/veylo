import {
  STANDARD_PAGE_TEMPLATES,
  type StandardPageTemplate,
} from "@/application/pages/standard-templates";
import { Icon } from "@/ui/primitives/icon";
import styles from "@/ui/editor/page-template-starter.module.css";

function useTemplateOptionAction(
  template: StandardPageTemplate,
  onSelect: (template: StandardPageTemplate) => void,
) {
  return () => {
    onSelect(template);
  };
}

function TemplateOptionButton({
  template,
  disabled,
  onSelect,
}: {
  template: StandardPageTemplate;
  disabled: boolean;
  onSelect: (template: StandardPageTemplate) => void;
}) {
  const handleClick = useTemplateOptionAction(template, onSelect);
  return (
    <button
      type="button"
      className={styles.option}
      disabled={disabled}
      aria-label={`${template.title}テンプレート`}
      onClick={handleClick}
    >
      <span className={styles.icon} aria-hidden="true">
        {template.icon}
      </span>
      <span className={styles.title}>{template.title}</span>
    </button>
  );
}

export function PageTemplateStarter({
  templates = STANDARD_PAGE_TEMPLATES,
  disabled = false,
  align = "start",
  onSelect,
}: {
  templates?: readonly StandardPageTemplate[];
  disabled?: boolean;
  align?: "start" | "center";
  onSelect: (template: StandardPageTemplate) => void;
}) {
  if (templates.length === 0) return null;

  return (
    <section
      className={styles.section}
      data-align={align === "center" ? "center" : undefined}
      aria-label="標準テンプレート"
      data-testid="page-template-starter"
    >
      <div className={styles.header}>
        <Icon name="template" size={14} />
        <span>テンプレート</span>
      </div>
      <div className={styles.list}>
        {templates.map((template) => (
          <TemplateOptionButton
            key={template.id}
            template={template}
            disabled={disabled}
            onSelect={onSelect}
          />
        ))}
      </div>
    </section>
  );
}
