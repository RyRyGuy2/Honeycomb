/** Clean Junie's terminal wrapper while preserving the model's answer and formatting. */
export function cleanJunieOutput(output: string): string {
  const text = output.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r\n/g, "\n");
  // Only remove the wrapper when Junie emitted its own result heading.
  const heading = /(?:^|\n)[^\p{L}\p{N}\n]*TASK RESULT[ \t]*(?:\n|$)/u.exec(text);
  if (heading && (heading.index === 0 || /^\s*Authenticated successfully\b/i.test(text))) return text.slice(heading.index + heading[0].length).trim();
  const inline = /^\s*Authenticated successfully\s+TASK RESULT\s+/i.exec(text);
  return inline ? text.slice(inline[0].length).trim() : text;
}
