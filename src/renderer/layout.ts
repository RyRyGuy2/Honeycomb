import { createSignal } from "./signal.js";

const KEY = "sidebar-collapsed";
export const layoutSignal = createSignal();
export const layout = { collapsed: localStorage.getItem(KEY) === "true" };

function apply() {
  document.body.classList.toggle("sidebar-collapsed", layout.collapsed);
}
apply();

export function toggleSidebar() {
  layout.collapsed = !layout.collapsed;
  localStorage.setItem(KEY, String(layout.collapsed));
  apply();
  layoutSignal.changed();
}

/** The width in pixels of the columns to the left of the open view. */
export function leftColumnsWidth() {
  return [...document.querySelectorAll<HTMLElement>(".sidebar, .view-panel")].reduce((total, column) => total + column.offsetWidth, 0);
}
