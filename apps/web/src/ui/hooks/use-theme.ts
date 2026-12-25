import { useSyncExternalStore } from "react";

const themeKey = "veylo-theme";
const themeEvent = "veylo:theme";

export const LIGHT_THEME_COLOR = "#f8faff";
const DARK_THEME_COLOR = "#0d0d0d";

export const THEME_INIT_SCRIPT =
  'try{if(localStorage.getItem("veylo-theme")==="dark"){document.documentElement.dataset.mode="dark";var m=document.querySelector(\'meta[name="theme-color"]\');if(m)m.setAttribute("content","#0d0d0d");var s=document.querySelector(\'meta[name="apple-mobile-web-app-status-bar-style"]\');if(s)s.setAttribute("content","black");}}catch{}';

export function themeColorForMode(dark: boolean): string {
  return dark ? DARK_THEME_COLOR : LIGHT_THEME_COLOR;
}

export function statusBarStyleForMode(dark: boolean): "default" | "black" {
  return dark ? "black" : "default";
}

function subscribe(onChange: () => void) {
  window.addEventListener("storage", onChange);
  window.addEventListener(themeEvent, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(themeEvent, onChange);
  };
}

function getSnapshot() {
  return localStorage.getItem(themeKey) === "dark";
}

function getServerSnapshot() {
  return false;
}

function toggleDark() {
  localStorage.setItem(themeKey, getSnapshot() ? "light" : "dark");
  window.dispatchEvent(new Event(themeEvent));
}

export function useTheme() {
  const dark = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  return { dark, toggleDark };
}
