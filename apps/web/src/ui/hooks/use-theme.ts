import { useSyncExternalStore } from "react";

const themeKey = "veylo-theme";
const themeEvent = "veylo:theme";

const LIGHT_THEME_COLOR = "#f8faff";
const DARK_THEME_COLOR = "#0d0d0d";

export const THEME_INIT_SCRIPT =
  'try{var d=localStorage.getItem("veylo-theme")==="dark";if(d)document.documentElement.dataset.mode="dark";var u=function(n,c){var m=document.querySelector(\'meta[name="\'+n+\'"]\');if(!m){m=document.createElement("meta");m.name=n;document.head.appendChild(m);}m.setAttribute("content",c);};u("theme-color",d?"#0d0d0d":"#f8faff");u("apple-mobile-web-app-status-bar-style",d?"black":"default");}catch{}';

function themeColorForMode(dark: boolean): string {
  return dark ? DARK_THEME_COLOR : LIGHT_THEME_COLOR;
}

function statusBarStyleForMode(dark: boolean): "default" | "black" {
  return dark ? "black" : "default";
}

function setHeadMeta(name: string, content: string) {
  let meta = document.querySelector(`meta[name="${name}"]`);
  if (!meta) {
    meta = document.createElement("meta");
    meta.setAttribute("name", name);
    document.head.appendChild(meta);
  }
  meta.setAttribute("content", content);
}

export function syncThemeMeta(dark: boolean) {
  setHeadMeta("theme-color", themeColorForMode(dark));
  setHeadMeta("apple-mobile-web-app-status-bar-style", statusBarStyleForMode(dark));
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
