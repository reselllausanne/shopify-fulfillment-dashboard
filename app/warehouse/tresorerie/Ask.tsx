"use client";

import { useState, type ReactNode } from "react";
import { errorMessage } from "../_lib/api";
import { Btn, Field, Modal, Notice, inputCls } from "../_components/ui";

/** A short form in a dialog: one text field (mandatory) and a confirm button. */
export default function Ask({
  title,
  label,
  placeholder,
  minLength = 3,
  confirmLabel,
  danger,
  extra,
  onCancel,
  onConfirm,
}: {
  title: string;
  label: string;
  placeholder?: string;
  minLength?: number;
  confirmLabel: string;
  danger?: boolean;
  extra?: ReactNode;
  onCancel: () => void;
  onConfirm: (text: string) => Promise<void>;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valid = text.trim().length >= minLength;

  const submit = async () => {
    if (!valid || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirm(text.trim());
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      title={title}
      onClose={onCancel}
      tone={danger ? "red" : undefined}
      footer={
        <>
          <Btn variant="ghost" onClick={onCancel}>
            Fermer
          </Btn>
          <Btn variant={danger ? "danger" : "primary"} disabled={!valid} busy={busy} onClick={() => void submit()}>
            {confirmLabel}
          </Btn>
        </>
      }
    >
      <div className="space-y-3">
        {extra}
        <Field label={label}>
          <input className={inputCls} value={text} placeholder={placeholder} maxLength={200} autoFocus onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void submit()} />
        </Field>
        {error ? <Notice tone="red">{error}</Notice> : null}
      </div>
    </Modal>
  );
}
