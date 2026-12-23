import type { HoneycombApi } from "../shared/contracts.js";

declare global {
  interface Window {
    honeycomb: HoneycombApi;
    markdownit(options: { html: boolean; breaks?: boolean }): {
      disable(rule: string): void;
      render(text: string): string;
    };
  }
}

const markdown = window.markdownit({ html: false });
const replies = window.markdownit({ html: false, breaks: true });
for (const renderer of [markdown, replies]) renderer.disable("image");

/** Raw HTML in the source is escaped, so the result is safe to place in the page. */
export function renderMarkdown(text: string) {
  return markdown.render(text);
}

/** Models use single line breaks for lists and verse, so a reply keeps them. Files follow standard Markdown. */
export function renderReply(text: string) {
  return replies.render(text);
}
