import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

export function Glyph({
  name,
  size = 16
}: {
  name: "plus" | "arrow" | "close" | "check" | "warn" | "spark" | "folder" | "external" | "chevron";
  size?: number;
}) {
  const paths: Record<string, ReactNode> = {
    plus: <path d="M8 3v10M3 8h10" />,
    arrow: <path d="M3 8h9M8.5 4.5 12 8l-3.5 3.5" />,
    close: <path d="m3.5 3.5 9 9m0-9-9 9" />,
    check: <path d="m3 8.5 3.2 3L13 5" />,
    warn: <path d="M8 2.5 14 13H2L8 2.5Zm0 3.5v3.2M8 11.3v.2" />,
    spark: <path d="M8 2v4M8 10v4M2 8h4M10 8h4M3.8 3.8l2.4 2.4M9.8 9.8l2.4 2.4M12.2 3.8 9.8 6.2M6.2 9.8l-2.4 2.4" />,
    folder: <path d="M2 4h4l1.5 2H14v7H2V4Z" />,
    external: <path d="M9 2h5v5M14 2 7 9M12 9v5H2V4h5" />,
    chevron: <path d="m5 3 5 5-5 5" />
  };
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {paths[name]}
    </svg>
  );
}

export function Button({
  children,
  variant = "secondary",
  size = "md",
  busy = false,
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "sm" | "md";
  busy?: boolean;
}) {
  return (
    <button
      {...rest}
      className={`btn btn--${variant} btn--${size} ${rest.className ?? ""}`}
      disabled={rest.disabled || busy}
      aria-busy={busy || undefined}
    >
      {busy ? <span className="spinner" aria-hidden="true" /> : null}
      <span>{children}</span>
    </button>
  );
}

export function Seal({
  state,
  children
}: {
  state: "idle" | "ink" | "accent" | "ok" | "warn" | "bad";
  children: ReactNode;
}) {
  return <span className={`seal seal--${state}`}>{children}</span>;
}

export function Stepper({
  steps,
  current,
  completed,
  onSelect
}: {
  steps: readonly string[];
  current: number;
  completed: readonly boolean[];
  onSelect: (step: number) => void;
}) {
  return (
    <ol className="stepper" aria-label="能力设计进度">
      {steps.map((label, index) => {
        const number = index + 1;
        const open = number === 1 || number <= current || completed[index - 1] === true;
        const active = number === current;
        return (
          <li key={label} className={`stepper__item ${active ? "is-active" : ""} ${open ? "is-open" : "is-locked"}`}>
            <button
              type="button"
              onClick={() => open && onSelect(number)}
              disabled={!open}
              aria-current={active ? "step" : undefined}
              title={open ? label : `完成上一步后解锁：${label}`}
            >
              <span className="stepper__no">{String(number).padStart(2, "0")}</span>
              <span className="stepper__label">{label}</span>
              {completed[index] ? <Glyph name="check" size={12} /> : null}
            </button>
          </li>
        );
      })}
    </ol>
  );
}

export function Field({
  label,
  hint,
  error,
  children,
  wide = false
}: {
  label: string;
  hint?: string;
  error?: string;
  children: ReactNode;
  wide?: boolean;
}) {
  return (
    <label className={`field ${wide ? "field--wide" : ""}`}>
      <span className="field__label">{label}</span>
      {hint ? <span className="field__hint">{hint}</span> : null}
      {children}
      {error ? <span className="field__error">{error}</span> : null}
    </label>
  );
}

export function LinesInput({
  value,
  onChange,
  rows = 3,
  placeholder
}: {
  value: string[];
  onChange: (next: string[]) => void;
  rows?: number;
  placeholder?: string;
}) {
  return (
    <textarea
      className="input input--area"
      rows={rows}
      value={value.join("\n")}
      placeholder={placeholder}
      onChange={(event) =>
        onChange(
          event.target.value
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean)
        )
      }
    />
  );
}

export function Modal({
  open,
  onClose,
  title,
  eyebrow,
  children,
  footer,
  wide = false
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  eyebrow?: string;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const restore = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    restore.current = document.activeElement as HTMLElement;
    const node = ref.current;
    const focusable = node
      ? Array.from(
          node.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
          )
        )
      : [];
    focusable[0]?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== "Tab" || !focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    document.documentElement.classList.add("modal-open");
    return () => {
      document.removeEventListener("keydown", onKey);
      document.documentElement.classList.remove("modal-open");
      restore.current?.focus();
    };
  }, [open, onClose]);

  if (!open) return null;
  return createPortal(
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className={`modal ${wide ? "modal--wide" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={ref}
      >
        <header className="modal__head">
          <div>
            {eyebrow ? <p className="eyebrow">{eyebrow}</p> : null}
            <h2 id={titleId} className="modal__title">
              {title}
            </h2>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <Glyph name="close" />
          </button>
        </header>
        <div className="modal__body">{children}</div>
        {footer ? <footer className="modal__foot">{footer}</footer> : null}
      </div>
    </div>,
    document.body
  );
}

export function Toast({ message, tone }: { message: string; tone: "ok" | "bad" | "info" }) {
  return (
    <div className={`toast toast--${tone}`} role="status">
      {tone === "ok" ? <Glyph name="check" /> : tone === "bad" ? <Glyph name="warn" /> : <Glyph name="spark" />}
      <span>{message}</span>
    </div>
  );
}

export function Spinner({ label = "处理中" }: { label?: string }) {
  return (
    <span className="loading" role="status">
      <span className="spinner" aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}

export function RevisionSpine({
  revision,
  status,
  compact = false
}: {
  revision: number;
  status: string;
  compact?: boolean;
}) {
  const cuts = Math.min(Math.max(revision, 1), 9);
  return (
    <div className={`spine ${compact ? "spine--compact" : ""}`} data-status={status} aria-hidden="true">
      <span className="spine__rail" />
      <span className="spine__cuts">
        {Array.from({ length: cuts }, (_, index) => (
          <span className="spine__cut" key={index} data-latest={index === cuts - 1 || undefined} />
        ))}
      </span>
      <span className="spine__seal">{String(revision).padStart(2, "0")}</span>
    </div>
  );
}

export function StatusStamps({ status }: { status: string }) {
  const order = ["draft", "deployed", "verified"] as const;
  const reached =
    status === "verified" ? 3 : status === "deployed" ? 2 : status === "conflict" ? 1 : 1;
  return (
    <div className="stamps" aria-label={`状态：${status}`}>
      {order.map((key, index) => (
        <span
          key={key}
          data-current={index === reached - 1 || undefined}
          className={`stamp ${index < reached ? "stamp--ink" : ""} ${status === "conflict" && index === 0 ? "stamp--warn" : ""}`}
        >
          {key === "draft" ? "Draft" : key === "deployed" ? "Deployed" : "Verified"}
        </span>
      ))}
    </div>
  );
}
