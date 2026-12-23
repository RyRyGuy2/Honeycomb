import type { ReactNode } from "react";

const icons = {
  compose: <><path d="M20 13v5a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 18V7a2.5 2.5 0 0 1 2.5-2.5H11" /><path d="m17.5 3.5 3 3L13 14l-3.8.8L10 11z" /></>,
  chats: <path d="M12 4.5c-4.7 0-8.5 3-8.5 6.8 0 2.2 1.2 4.1 3.2 5.4L6 20l3.8-2c.7.1 1.4.2 2.2.2 4.7 0 8.5-3.1 8.5-6.9S16.7 4.5 12 4.5Z" />,
  terminal: <><rect x="3" y="4" width={18} height={16} rx="2" /><path d="M15 4v16M6 9l3 3-3 3" /></>,
  workflows: <><rect x="9" y="3.5" width={6} height={5} rx="1.2" /><path d="M12 8.5v3m-6 3v-3h12v3" /><rect x="3" y="14.5" width={6} height={5} rx="1.2" /><rect x="15" y="14.5" width={6} height={5} rx="1.2" /></>,
  documents: <><path d="M7 3.5h7l4 4v13H7a2 2 0 0 1-2-2v-13a2 2 0 0 1 2-2Z" /><path d="M14 3.5v4h4M8.5 12h7m-7 4h5" /></>,
  connectors: <path d="M9 3.5v5m6-5v5m-9 0h12m-11 0v3a5 5 0 0 0 10 0v-3m-5 8v4" />,
  usage: <path d="M4 20h16M6 17v-5m6 5V5m6 12V9" />,
  settings: <><path d="M4 7h9m5 0h2M4 17h2m5 0h9" /><circle cx="15.5" cy="7" r="2.5" /><circle cx="8.5" cy="17" r="2.5" /></>,
  search: <><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4.5 4.5" /></>,
  sidebar: <><rect x="3.5" y="4.5" width={17} height={15} rx="2.5" /><path d="M9.5 4.5v15" /></>,
  folder: <path d="M3.5 7.5v10a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2H12l-2-2.5H5.5a2 2 0 0 0-2 2.5Z" />,
  plus: <path d="M12 5v14M5 12h14" />,
  chevron: <path d="m7 10 5 5 5-5" />,
  send: <path d="M12 19V5m-6 6 6-6 6 6" />,
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof icons;

export function Icon({ name }: { name: IconName }) {
  return <svg className="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">{icons[name]}</svg>;
}
