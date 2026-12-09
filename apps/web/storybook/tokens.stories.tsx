import type { Meta, StoryObj } from "@storybook/react-vite";

const colors = [
  "paper",
  "canvas",
  "sidebar",
  "ink",
  "muted",
  "faint",
  "line",
  "control-line",
  "primary",
  "primary-hover",
  "on-primary",
  "accent",
  "on-accent",
  "danger",
  "on-danger",
  "wash",
  "hover",
];
const typography = ["text-xs", "text-sm", "text-base"];
const spacing = [
  "space-0-5",
  "space-1",
  "space-2",
  "space-3",
  "space-4",
  "space-5",
  "space-6",
  "space-7",
];
const controls = ["control-sm", "control-row", "control-md", "control-touch"];
const icons = ["icon-sm", "icon-md"];
const radii = ["radius-sm", "radius-md", "radius-lg"];
const layers = [
  "layer-editor-chrome",
  "layer-notification",
  "layer-backdrop",
  "layer-sidebar",
  "layer-popover",
  "layer-modal",
];
const varName = (name: string) => `var(--${name})`;
const colorSamples = colors.map((name) => ({ name, style: { background: varName(name) } }));
const typographySamples = typography.map((name) => ({ name, style: { fontSize: varName(name) } }));
const spacingSamples = spacing.map((name) => ({
  name,
  style: { width: varName(name), height: "var(--space-5)", background: "var(--accent)" },
}));
const controlSamples = controls.map((name) => ({
  name,
  style: { height: varName(name), background: "var(--wash)", borderRadius: "var(--radius-sm)" },
}));
const iconSamples = icons.map((name) => ({
  name,
  style: {
    width: varName(name),
    height: varName(name),
    background: "var(--accent)",
    borderRadius: "var(--radius-sm)",
  },
}));
const radiusSamples = radii.map((name) => ({
  name,
  style: { borderRadius: varName(name), background: "var(--wash)" },
}));
const shadowStyle = {
  boxShadow: "var(--shadow-popover)",
  background: "var(--paper)",
  border: "var(--border-width) solid var(--line)",
};
const disabledStyle = { opacity: "var(--disabled-opacity)" };

function Colors() {
  return (
    <ul className="token-grid">
      {colorSamples.map(({ name, style }) => (
        <li key={name} className="token-card">
          <span className="token-swatch" style={style} />
          <code>--{name}</code>
        </li>
      ))}
    </ul>
  );
}

function Typography() {
  return (
    <ul className="token-grid">
      {typographySamples.map(({ name, style }) => (
        <li key={name} className="token-card">
          <span style={style}>Veylo サンプル Aa</span>
          <code>--{name}</code>
        </li>
      ))}
    </ul>
  );
}

function Spacing() {
  return (
    <ul className="token-grid">
      {spacingSamples.map(({ name, style }) => (
        <li key={name} className="token-card">
          <span style={style} />
          <code>--{name}</code>
        </li>
      ))}
    </ul>
  );
}

function ControlSizes() {
  return (
    <ul className="token-grid">
      {controlSamples.map(({ name, style }) => (
        <li key={name} className="token-card">
          <span style={style} />
          <code>--{name}</code>
        </li>
      ))}
    </ul>
  );
}

function IconSizes() {
  return (
    <ul className="token-grid">
      {iconSamples.map(({ name, style }) => (
        <li key={name} className="token-card">
          <span style={style} />
          <code>--{name}</code>
        </li>
      ))}
    </ul>
  );
}

function Radii() {
  return (
    <ul className="token-grid">
      {radiusSamples.map(({ name, style }) => (
        <li key={name} className="token-card">
          <span className="token-swatch" style={style} />
          <code>--{name}</code>
        </li>
      ))}
    </ul>
  );
}

function Tokens() {
  return (
    <main>
      <h1>デザイントークン</h1>
      <h2>色・状態色</h2>
      <Colors />
      <h2>タイポグラフィ</h2>
      <Typography />
      <h2>余白</h2>
      <Spacing />
      <h2>操作サイズ</h2>
      <ControlSizes />
      <h2>アイコンサイズ</h2>
      <IconSizes />
      <h2>角丸</h2>
      <Radii />
      <h2>影・無効状態・レイヤー</h2>
      <ul className="token-grid">
        <li className="token-card">
          <span className="token-swatch" style={shadowStyle} />
          <code>--shadow-popover</code>
        </li>
        <li className="token-card">
          <button type="button" disabled style={disabledStyle}>
            無効状態
          </button>
          <code>--disabled-opacity</code>
        </li>
        {layers.map((name) => (
          <li key={name} className="token-card">
            <code>--{name}</code>
          </li>
        ))}
      </ul>
      <h2>境界線・フォーカス</h2>
      <div className="token-card">
        <code>--border-width / --focus-ring / --focus-offset</code>
        <button type="button">Tab でフォーカス</button>
      </div>
    </main>
  );
}

const meta = { title: "Foundations/Tokens", component: Tokens } satisfies Meta<typeof Tokens>;

export default meta;
type Story = StoryObj<typeof meta>;
export const Catalog: Story = {};
