type ZoomInput = Pick<Electron.Input, "type" | "key" | "code" | "control" | "meta" | "alt" | "isComposing">;

export function zoomShortcut(input: ZoomInput, platform: NodeJS.Platform): "in" | "out" | "reset" | undefined {
  if (input.isComposing || input.alt || !(platform === "darwin" ? input.meta && !input.control : input.control && !input.meta)) return;
  if (["+", "=", "Add"].includes(input.key) || ["Equal", "NumpadAdd"].includes(input.code)) return "in";
  if (["-", "_", "Subtract"].includes(input.key) || ["Minus", "NumpadSubtract"].includes(input.code)) return "out";
  if (input.key === "0" || ["Digit0", "Numpad0"].includes(input.code)) return "reset";
}
