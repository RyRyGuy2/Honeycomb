import { useState } from "react";
import type { ComponentProps, ReactNode } from "react";

/** A labelled control as used by the workflow and agent graph editors. */
export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="workflow-field">
      <span className="workflow-field-label">{label}</span>
      {children}
      {hint && <span className="workflow-field-hint">{hint}</span>}
    </label>
  );
}

/**
 * A bounded whole number. What is typed stays as typed until the field is left, so a value can pass
 * through an out-of-range or empty state while it is being edited.
 */
export function NumberField({ value, min, max, onChange, ...input }: Omit<ComponentProps<"input">, "value" | "min" | "max" | "onChange"> & {
  value: number; min: number; max: number; onChange: (value: number) => void;
}) {
  const [text, setText] = useState<string>();
  return (
    <input {...input} type="number" step={1} min={min} max={max} value={text ?? String(Math.round(value))}
      onChange={(event) => {
        setText(event.target.value);
        const next = Number.parseInt(event.target.value, 10);
        if (Number.isFinite(next)) onChange(Math.min(max, Math.max(min, next)));
      }}
      onBlur={() => setText(undefined)} />
  );
}

/** Keeps exactly what is typed until the field is left, while `onText` stores the parsed value. */
export function DraftInput({ value, onText, ...input }: Omit<ComponentProps<"input">, "value" | "onChange"> & {
  value: string; onText: (text: string) => void;
}) {
  const [text, setText] = useState<string>();
  return (
    <input {...input} value={text ?? value} onBlur={() => setText(undefined)}
      onChange={(event) => { setText(event.target.value); onText(event.target.value); }} />
  );
}

/** A labelled control as used in Settings and the usage tracker. */
export function ModelField({ label, children }: { label: string; children: ReactNode }) {
  return <label className="model-field"><span>{label}</span>{children}</label>;
}
