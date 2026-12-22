import {
  ComboboxItem,
  ComboboxList,
  ComboboxPopover,
  ComboboxProvider,
  ComboboxSelect,
  Menu,
  MenuButton,
  MenuItem,
  MenuProvider,
  ToolbarItem,
  Tooltip,
  TooltipAnchor,
  TooltipProvider,
  useComboboxStore,
} from "@ariakit/react";
import { components } from "@blocknote/ariakit";
import { mergeCSSClasses } from "@blocknote/core";
import { ja } from "@blocknote/core/locales";
import {
  type ComponentProps,
  type Components,
  preventFocusOnTap,
  usePortalElement,
} from "@blocknote/react";
import { type ChangeEvent, createContext, forwardRef, useContext } from "react";
import { Icon, type IconName } from "@/ui/primitives/icon";
import styles from "@/ui/editor/editor.module.css";

type ToolbarButtonProps = ComponentProps["FormattingToolbar"]["Button"] & {
  "data-test"?: string;
};
type ToolbarSelectProps = ComponentProps["FormattingToolbar"]["Select"];
type MenuRootProps = ComponentProps["Generic"]["Menu"]["Root"];
type MenuDropdownProps = ComponentProps["Generic"]["Menu"]["Dropdown"];
type MenuItemProps = ComponentProps["Generic"]["Menu"]["Item"];
type FormTextInputProps = ComponentProps["Generic"]["Form"]["TextInput"];
type AttachmentInputProps = ComponentProps["FilePanel"]["FileInput"];

const EditorMenuContext = createContext<{
  portalElement: HTMLElement | null;
  preventFocusOnOpen: boolean;
}>({ portalElement: null, preventFocusOnOpen: false });

const chevronDownStyle = { transform: "rotate(90deg)" } as const;
const trailingIconStyle = { marginInlineStart: "auto" } as const;
const preventAutoFocus = () => false;

const TOOLBAR_ICON_BY_DATA_TEST: Record<string, IconName> = {
  bold: "bold",
  italic: "italic",
  underline: "underline",
  strike: "strike",
  code: "inlineCode",
  alignTextLeft: "alignLeft",
  alignTextCenter: "alignCenter",
  alignTextRight: "alignRight",
  nestBlock: "indent",
  unnestBlock: "outdent",
  createLink: "link",
};

const TOOLBAR_ICON_BY_LABEL: Record<string, IconName> = {
  [ja.formatting_toolbar.file_caption.tooltip]: "caption",
  [ja.formatting_toolbar.file_replace.tooltip.image]: "replace",
  [ja.formatting_toolbar.file_replace.tooltip.video]: "replace",
  [ja.formatting_toolbar.file_replace.tooltip.audio]: "replace",
  [ja.formatting_toolbar.file_replace.tooltip.file]: "replace",
  [ja.formatting_toolbar.file_rename.tooltip.image]: "edit",
  [ja.formatting_toolbar.file_rename.tooltip.video]: "edit",
  [ja.formatting_toolbar.file_rename.tooltip.audio]: "edit",
  [ja.formatting_toolbar.file_rename.tooltip.file]: "edit",
  [ja.formatting_toolbar.file_delete.tooltip.image]: "trash",
  [ja.formatting_toolbar.file_delete.tooltip.video]: "trash",
  [ja.formatting_toolbar.file_delete.tooltip.audio]: "trash",
  [ja.formatting_toolbar.file_delete.tooltip.file]: "trash",
  [ja.formatting_toolbar.file_download.tooltip.image]: "download",
  [ja.formatting_toolbar.file_download.tooltip.video]: "download",
  [ja.formatting_toolbar.file_download.tooltip.audio]: "download",
  [ja.formatting_toolbar.file_download.tooltip.file]: "download",
  [ja.formatting_toolbar.file_preview_toggle.tooltip]: "eye",
  "Toggle preview": "eye",
  [ja.formatting_toolbar.table_cell_merge.tooltip]: "mergeCells",
  [ja.link_toolbar.open.tooltip]: "externalLink",
  [ja.link_toolbar.delete.tooltip]: "unlink",
};

function resolveToolbarIconName(
  dataTest: string | undefined,
  label: string | undefined,
  mainTooltip: string | undefined,
): IconName | undefined {
  if (dataTest && dataTest in TOOLBAR_ICON_BY_DATA_TEST) {
    return TOOLBAR_ICON_BY_DATA_TEST[dataTest];
  }
  if (label && label in TOOLBAR_ICON_BY_LABEL) return TOOLBAR_ICON_BY_LABEL[label];
  if (mainTooltip && mainTooltip in TOOLBAR_ICON_BY_LABEL) {
    return TOOLBAR_ICON_BY_LABEL[mainTooltip];
  }
  return undefined;
}

const EditorToolbarButton = forwardRef<HTMLButtonElement, ToolbarButtonProps>(
  function EditorToolbarButton(props, ref) {
    const {
      className,
      children,
      mainTooltip,
      secondaryTooltip,
      icon,
      isSelected,
      isDisabled,
      onClick,
      label,
      variant: _variant,
      "data-test": dataTest,
      ...rest
    } = props;
    const portalElement = usePortalElement();
    const mappedIcon = resolveToolbarIconName(dataTest, label, mainTooltip);
    const renderedIcon = mappedIcon ? <Icon name={mappedIcon} size={16} /> : icon;
    const button = (
      <ToolbarItem
        ref={ref}
        aria-label={label}
        data-test={dataTest}
        className={mergeCSSClasses("bn-ak-button bn-ak-secondary", className || "")}
        {...rest}
        onMouseDown={preventFocusOnTap}
        onClick={onClick}
        aria-pressed={isSelected}
        data-selected={isSelected ? "true" : undefined}
        disabled={isDisabled || false}
      >
        {renderedIcon}
        {children}
      </ToolbarItem>
    );
    if (!mainTooltip) return button;
    return (
      <TooltipProvider>
        <TooltipAnchor render={button} />
        <Tooltip
          className="bn-ak-tooltip"
          gutter={6}
          portal={portalElement !== null}
          portalElement={portalElement}
        >
          <span>{mainTooltip}</span>
          {secondaryTooltip ? (
            <kbd className="bn-ak-tooltip-shortcut" aria-hidden="true">
              {secondaryTooltip}
            </kbd>
          ) : null}
        </Tooltip>
      </TooltipProvider>
    );
  },
);

function useToolbarSelectStore(items: ToolbarSelectProps["items"], selectedText: string) {
  const handleValueChange = (value: string) => {
    items.find((item) => item.text === value)?.onClick();
  };
  return useComboboxStore({
    selectedValue: selectedText,
    setSelectedValue: handleValueChange,
  });
}

const EditorToolbarSelect = forwardRef<HTMLDivElement, ToolbarSelectProps>(
  function EditorToolbarSelect(
    { className, items, isDisabled, portalElement, preventFocusOnOpen },
    ref,
  ) {
    const selected = items.find((item) => item.isSelected) ?? items[0];
    const store = useToolbarSelectStore(items, selected.text);
    return (
      <ComboboxProvider store={store}>
        <ComboboxSelect
          className="bn-ak-button bn-ak-secondary"
          disabled={isDisabled}
          onMouseDown={preventFocusOnTap}
          render={<ToolbarItem />}
        >
          {selected.icon}
          <span>{selected.text}</span>
          <Icon name="chevron" size={14} style={chevronDownStyle} />
        </ComboboxSelect>
        <ComboboxPopover
          className={mergeCSSClasses("bn-ak-popover", className || "")}
          ref={ref}
          gutter={4}
          autoFocusOnShow={!preventFocusOnOpen}
          portal={portalElement !== null}
          portalElement={portalElement}
        >
          <ComboboxList>
            {items.map((item) => (
              <ComboboxItem
                key={item.text}
                className="bn-ak-select-item"
                value={item.text}
                focusOnHover={!preventFocusOnOpen}
                onMouseDown={preventFocusOnTap}
              >
                {item.icon}
                <span>{item.text}</span>
                {item.text === selected.text ? (
                  <Icon name="check" size={14} style={trailingIconStyle} />
                ) : null}
              </ComboboxItem>
            ))}
          </ComboboxList>
        </ComboboxPopover>
      </ComboboxProvider>
    );
  },
);

function useEditorMenuContextValue(
  portalElement: HTMLElement | null,
  preventFocusOnOpen?: boolean,
) {
  return { portalElement, preventFocusOnOpen: preventFocusOnOpen ?? false };
}

function EditorMenuRoot({
  children,
  onOpenChange,
  position,
  portalElement,
  preventFocusOnOpen,
}: MenuRootProps) {
  const value = useEditorMenuContextValue(portalElement, preventFocusOnOpen);
  return (
    <MenuProvider placement={position} setOpen={onOpenChange} virtualFocus>
      <EditorMenuContext.Provider value={value}>{children}</EditorMenuContext.Provider>
    </MenuProvider>
  );
}

const EditorMenuDropdown = forwardRef<HTMLDivElement, MenuDropdownProps>(
  function EditorMenuDropdown({ className, children }, ref) {
    const { portalElement, preventFocusOnOpen } = useContext(EditorMenuContext);
    return (
      <Menu
        unmountOnHide
        gutter={4}
        overflowPadding={8}
        className={mergeCSSClasses("bn-ak-menu", className || "")}
        autoFocusOnShow={preventFocusOnOpen ? preventAutoFocus : true}
        portal={portalElement !== null}
        portalElement={portalElement}
        ref={ref}
      >
        {children}
      </Menu>
    );
  },
);

const EditorMenuItem = forwardRef<HTMLDivElement, MenuItemProps>(function EditorMenuItem(
  { className, children, icon, checked, disabled, subTrigger, onClick },
  ref,
) {
  const { preventFocusOnOpen } = useContext(EditorMenuContext);
  const trailing = subTrigger ? (
    <Icon name="chevron" size={14} style={trailingIconStyle} />
  ) : checked ? (
    <Icon name="check" size={14} style={trailingIconStyle} />
  ) : null;
  if (subTrigger) {
    return (
      <MenuButton
        render={<MenuItem focusOnHover={!preventFocusOnOpen} onMouseDown={preventFocusOnTap} />}
        className={mergeCSSClasses("bn-ak-menu-item", className || "")}
        ref={ref}
        onClick={onClick}
        disabled={disabled}
      >
        {icon}
        {children}
        {trailing}
      </MenuButton>
    );
  }
  return (
    <MenuItem
      className={mergeCSSClasses("bn-ak-menu-item", className || "")}
      ref={ref}
      onClick={onClick}
      disabled={disabled}
      focusOnHover={!preventFocusOnOpen}
      onMouseDown={preventFocusOnTap}
    >
      {icon}
      {children}
      {trailing}
    </MenuItem>
  );
});

const BaseFormTextInput = components.Generic.Form.TextInput;

const EditorFormTextInput = forwardRef<HTMLInputElement, FormTextInputProps>(
  function EditorFormTextInput(props, ref) {
    const icon =
      props.name === "url" ? (
        <Icon name="link" size={16} />
      ) : props.name === "title" ? (
        <Icon name="text" size={16} />
      ) : (
        props.icon
      );
    return <BaseFormTextInput {...props} icon={icon} ref={ref} />;
  },
);

function EditorSuggestionLoader({ className }: { className?: string }) {
  return (
    <div className={className} aria-hidden="true">
      <Icon name="loader" size={16} />
    </div>
  );
}

function selectAttachmentFile(onChange: AttachmentInputProps["onChange"]) {
  return (event: ChangeEvent<HTMLInputElement>) => onChange(event.currentTarget.files?.[0] ?? null);
}

function AttachmentInput({ accept, placeholder, onChange }: AttachmentInputProps) {
  const selectFile = selectAttachmentFile(onChange);
  return (
    <label className={styles.attachmentPicker}>
      <input className="bn-visually-hidden" type="file" accept={accept} onChange={selectFile} />
      <Icon name="upload" size={16} />
      {placeholder}
    </label>
  );
}

export const editorComponents: Components = {
  ...components,
  FormattingToolbar: {
    ...components.FormattingToolbar,
    Button: EditorToolbarButton,
    Select: EditorToolbarSelect,
  },
  LinkToolbar: {
    ...components.LinkToolbar,
    Button: EditorToolbarButton,
    Select: EditorToolbarSelect,
  },
  FilePanel: {
    ...components.FilePanel,
    FileInput: AttachmentInput,
  },
  SuggestionMenu: {
    ...components.SuggestionMenu,
    Loader: EditorSuggestionLoader,
  },
  Generic: {
    ...components.Generic,
    Toolbar: {
      ...components.Generic.Toolbar,
      Button: EditorToolbarButton,
      Select: EditorToolbarSelect,
    },
    Form: {
      ...components.Generic.Form,
      TextInput: EditorFormTextInput,
    },
    Menu: {
      ...components.Generic.Menu,
      Root: EditorMenuRoot,
      Dropdown: EditorMenuDropdown,
      Item: EditorMenuItem,
    },
  },
};
