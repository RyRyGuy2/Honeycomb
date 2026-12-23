import type { ComponentProps } from "react";
import type { ModelOption, ModelPicker } from "../connectors.js";

function Group({ label, options }: { label: string; options: ModelOption[] }) {
  return (
    <optgroup label={label} hidden={!options.length}>
      {options.map((option) => <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>)}
    </optgroup>
  );
}

/** A connector's models, grouped by price and by whether they can be used now. */
export function ModelSelect({ picker, onSelect, ...select }: Omit<ComponentProps<"select">, "value" | "disabled" | "onChange" | "onSelect"> & {
  picker: ModelPicker; onSelect: (model: string) => void;
}) {
  return (
    <select {...select} value={picker.value} disabled={picker.disabled} onChange={(event) => onSelect(event.target.value)}>
      <option value="" disabled={picker.fallbackDisabled}>{picker.fallback}</option>
      <Group label="Free models" options={picker.free} />
      <Group label={picker.localLabel} options={picker.local} />
      <Group label="Online catalog · may require setup" options={picker.online} />
    </select>
  );
}
