import type { CSSProperties } from "react";
const paths: Record<string, string> = {
  note: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M8 13h8 M8 17h6",
  lock: "M5 11h14v10H5z M8 11V7a4 4 0 0 1 8 0v4 M12 15v2",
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
  alert: "M12 8v4m0 4h.01 M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z",
  shield: "m12 2 9 4v6c0 6-9 10-9 10S3 18 3 12V6z m-4 10 3 3 5-6",
  history: "M3 11a9 9 0 1 1 2 7 M3 4v7h7 M12 7v5l3 2",
  trash: "M3 6h18 M9 6V3h6v3 M5 6l1 15h12l1-15 M10 10v7 M14 10v7",
  cloud: "M6 18a5 5 0 0 1-1-10 7 7 0 0 1 13-2 6 6 0 0 1 0 12 M9 16l3-3 3 3 M12 13v9",
  close: "m6 6 12 12 M6 18 18 6",
  menu: "M4 6h16 M4 12h16 M4 18h16",
  arrow: "M5 12h14 m-5-5 5 5-5 5",
  download: "M12 3v12 m-5-5 5 5 5-5 M4 16v5h16v-5",
  upload: "M12 15V3 m-5 5 5-5 5 5 M4 16v5h16v-5",
  order: "M7 15l5 5 5-5 M7 9l5-5 5 5",
};
export function Icon({
  name,
  size = 16,
  style,
}: {
  name: string;
  size?: number;
  style?: CSSProperties;
}) {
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
      <path d={paths[name] ?? paths.note} />
    </svg>
  );
}
