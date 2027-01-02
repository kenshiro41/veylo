import type { CSSProperties } from "react";
const paths: Record<string, string> = {
  comment: "M4 3h16a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H9l-6 4V5a2 2 0 0 1 1-2z M8 9h9 M8 13h5",
  calendar: "M3 5h18v16H3z M7 3v4 M17 3v4 M3 10h18 M7 14h3v3H7z",
  template: "M3 3h18v18H3z M3 9h18 M10 9v12",
  note: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M8 13h8 M8 17h6",
  lock: "M5 11h14v10H5z M8 11V7a4 4 0 0 1 8 0v4 M12 15v2",
  unlock: "M5 11h14v10H5z M8 11V7a4 4 0 0 1 7.4-2 M12 15v2",
  search: "M21 21l-5-5 M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0",
  plus: "M12 5v14 M5 12h14",
  star: "m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9z",
  settings:
    "M9 3h6l.5 3L17 7l2.8-1.1 2 3.5-2.3 1.9v1.4l2.3 1.9-2 3.5L17 17l-1.5 1-.5 3H9l-.5-3L7 17l-2.8 1.1-2-3.5 2.3-1.9v-1.4L2.2 9.4l2-3.5L7 7l1.5-1z M12 9a3 3 0 1 0 0 6 3 3 0 1 0 0-6",
  sync: "M20 7a9 9 0 0 0-15-2L2 8 M2 3v5h5 M4 17a9 9 0 0 0 15 2l3-3 M22 21v-5h-5",
  chevron: "m9 6 6 6-6 6",
  up: "m18 15-6-6-6 6",
  down: "m6 9 6 6 6-6",
  key: "M14 6a5 5 0 1 0 0 10 5 5 0 0 0 0-10 M10 14l-8 8 M3 21l-2-2 M6 18l-2-2",
  sun: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8 M12 2v2 M12 20v2 M2 12h2 M20 12h2 M5 5l1 1 M18 18l1 1 M5 19l1-1 M18 6l1-1",
  moon: "M20 15A9 9 0 0 1 9 4a9 9 0 1 0 11 11",
  check: "m5 12 4 4L19 6",
  info: "M12 16v-4 M12 8h.01 M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z",
  tip: "M9 18h6 M10 22h4 M12 2a7 7 0 0 0-4 12.7c.6.4 1 1.1 1 1.8V17h6v-.5c0-.7.4-1.4 1-1.8A7 7 0 0 0 12 2Z",
  alert: "M12 8v4m0 4h.01 M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z",
  danger: "M7.86 2h8.28L22 7.86v8.28L16.14 22H7.86L2 16.14V7.86L7.86 2Z M12 8v4 M12 16h.01",
  toc: "M8 6h13 M11 12h10 M11 18h10 M3.5 6h.01 M6.5 12h.01 M6.5 18h.01",
  shield: "m12 2 9 4v6c0 6-9 10-9 10S3 18 3 12V6z m-4 10 3 3 5-6",
  history: "M3 11a9 9 0 1 1 2 7 M3 4v7h7 M12 7v5l3 2",
  trash: "M3 6h18 M9 6V3h6v3 M5 6l1 15h12l1-15 M10 10v7 M14 10v7",
  cloud: "M6 18a5 5 0 0 1-1-10 7 7 0 0 1 13-2 6 6 0 0 1 0 12 M9 16l3-3 3 3 M12 13v9",
  close: "m6 6 12 12 M6 18 18 6",
  menu: "M4 6h16 M4 12h16 M4 18h16",
  arrow: "M5 12h14 m-5-5 5 5-5 5",
  arrowLeft: "M19 12H5 m5-5-5 5 5 5",
  download: "M12 3v12 m-5-5 5 5 5-5 M4 16v5h16v-5",
  upload: "M12 15V3 m-5 5 5-5 5 5 M4 16v5h16v-5",
  order: "M7 15l5 5 5-5 M7 9l5-5 5 5",
  text: "M4 7V5h16v2 M12 5v14 M9 19h6",
  heading1: "M4 5v14 M12 5v14 M4 12h8 M16 10l2-2v11 M16 19h4",
  heading2: "M4 5v14 M11 5v14 M4 12h7 M15 10a2.5 2.5 0 0 1 5 0c0 2.5-5 4-5 9h5",
  heading3:
    "M4 5v14 M11 5v14 M4 12h7 M15 9.5a2.5 2.5 0 0 1 4.5 1.5c0 1.4-1.2 2-2.5 2 1.5 0 2.8.8 2.8 2.4A2.6 2.6 0 0 1 15 18",
  heading4: "M4 5v14 M11 5v14 M4 12h7 M19 19V8l-4 7h5",
  heading5: "M4 5v14 M11 5v14 M4 12h7 M20 8h-4l-.5 4.5a3 3 0 1 1 0 5.5",
  heading6:
    "M4 5v14 M11 5v14 M4 12h7 M19 8.5A3 3 0 0 0 15 11v5a2.5 2.5 0 1 0 5 0 2.5 2.5 0 0 0-5 0",
  bulletList: "M9 6h11 M9 12h11 M9 18h11 M4.5 6h.01 M4.5 12h.01 M4.5 18h.01",
  numberedList: "M10 6h10 M10 12h10 M10 18h10 M4 6h1v4 M4 10h2 M4 14h2l-2 3h2",
  checkList: "M3 5h5v5H3z M12 7h9 M3 14l2 2 4-4 M12 16h9",
  toggleList: "m4 8 5 4-5 4z M12 7h9 M12 12h9 M12 17h9",
  quote: "M6 17h3l2-4V7H5v6h3z M15 17h3l2-4V7h-6v6h3z",
  code: "m16 18 6-6-6-6 M8 6l-6 6 6 6",
  math: "M18 6H7l6 6-6 6h11",
  divider: "M4 12h16 M7 7h10 M7 17h10",
  table: "M3 5h18v14H3z M3 10h18 M3 15h18 M9 5v14 M15 5v14",
  image: "M3 5h18v14H3z M8.5 10a1.5 1.5 0 1 0 0-.01 M21 15l-5-5L5 19",
  camera:
    "M4 7h3l2-2h6l2 2h3a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2Z M12 17a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z",
  zoomIn: "M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z M21 21l-4.3-4.3 M11 8v6 M8 11h6",
  zoomOut: "M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z M21 21l-4.3-4.3 M8 11h6",
  resize: "M4 12h16 M8 8l-4 4 4 4 M16 8l4 4-4 4",
  video: "M3 6h13v12H3z m13 4 5-3v10l-5-3",
  audio: "M9 18V5l10-2v13 M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0 M19 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
  file: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6",
  emoji: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18 M9 10h.01 M15 10h.01 M8.5 14a4 4 0 0 0 7 0",
  grip: "M9 5h.01 M9 12h.01 M9 19h.01 M15 5h.01 M15 12h.01 M15 19h.01",
  bold: "M6 4h8a4 4 0 0 1 0 8H6z M6 12h9a4 4 0 0 1 0 8H6z",
  italic: "M19 4h-9 M14 20H5 M15 4 9 20",
  underline: "M6 4v7a6 6 0 0 0 12 0V4 M4 20h16",
  strike:
    "M4 12h16 M16 7.5c0-2-1.8-3.5-4-3.5s-4 1.3-4 3.2c0 1.4.8 2.3 2.5 3 M8 16.5c.4 2 2 3.5 4.2 3.5 2.4 0 4.3-1.4 4.3-3.5",
  inlineCode: "m16 18 6-6-6-6 M8 6l-6 6 6 6",
  alignLeft: "M4 6h16 M4 12h10 M4 18h14",
  alignCenter: "M4 6h16 M7 12h10 M5 18h14",
  alignRight: "M4 6h16 M10 12h10 M6 18h14",
  indent: "M3 6h18 M11 12h10 M3 18h18 M3 9l4 3-4 3",
  outdent: "M3 6h18 M11 12h10 M3 18h18 M7 9l-4 3 4 3",
  link: "M10 13a5 5 0 0 0 7.5.5l2.5-2.5a5 5 0 0 0-7-7l-1.5 1.5 M14 11a5 5 0 0 0-7.5-.5L4 13a5 5 0 0 0 7 7l1.5-1.5",
  unlink:
    "M10 13a5 5 0 0 0 7.5.5l2.5-2.5a5 5 0 0 0-7-7l-1.5 1.5 M14 11a5 5 0 0 0-7.5-.5L4 13a5 5 0 0 0 7 7l1.5-1.5 M3 3l18 18",
  externalLink: "M15 3h6v6 M10 14 21 3 M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6",
  copy: "M9 9h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V11a2 2 0 0 1 2-2z M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1",
  edit: "M12 20h9 M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z",
  suggest: "M12 20h9 M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z M4 6h5 M6.5 3.5v5",
  caption: "M4 6h16v12H4z M8 14h8",
  altText: "M3 5h18v14H3z M7 10h4 M7 14h10 M15 9.5a1 1 0 1 0 0-.01",
  replace: "M3 12a9 9 0 0 1 15-6.7L21 8 M21 3v5h-5 M21 12a9 9 0 0 1-15 6.7L3 16 M3 21v-5h5",
  eye: "M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6 M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6",
  mergeCells: "M3 5h18v14H3z M9 5v14 M15 5v14 M8 12h8",
  splitCells: "M3 5h18v14H3z M12 5v14 M8 9l-2 3 2 3 M16 9l2 3-2 3",
  rowAdd: "M3 6h18 M3 12h18 M12 16v5 M9.5 18.5h5",
  colAdd: "M6 3v18 M12 3v18 M16 12h5 M18.5 9.5v5",
  undo: "M9 14 4 9l5-5 M4 9h10.5a5.5 5.5 0 0 1 0 11H11",
  redo: "M15 14l5-5-5-5 M20 9H9.5a5.5 5.5 0 0 0 0 11H13",
  moreHorizontal: "M5 12h.01 M12 12h.01 M19 12h.01",
  palette:
    "M12 3a9 9 0 1 0 0 18h1.5a2 2 0 0 0 1.4-3.4 1.5 1.5 0 0 1 1.1-2.6H18a3 3 0 0 0 3-3A9 9 0 0 0 12 3Z M7.5 10.5h.01 M10.5 7.5h.01 M15.5 8.5h.01",
  loader: "M12 3a9 9 0 1 1-6.4 2.6",
} as const satisfies Record<string, string>;

export type IconName = keyof typeof paths;

export function Icon({
  name,
  size = 16,
  style,
}: {
  name: IconName | (string & {});
  size?: number;
  style?: CSSProperties;
}) {
  const pathMap: Record<string, string> = paths;
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={style}
    >
      <path d={pathMap[name] ?? paths.note} />
    </svg>
  );
}
