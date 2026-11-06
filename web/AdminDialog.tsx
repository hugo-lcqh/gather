import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode, RefObject } from 'react';
import './google-account-ui.css';

export interface AdminDialogProps {
  open: boolean;
  title: string;
  description?: ReactNode;
  children?: ReactNode;
  actions: ReactNode;
  busy?: boolean;
  onCancel: () => void;
  /** Use a submit button in actions. Promise completion is guarded against repeats. */
  onSubmit?: () => void | Promise<void>;
  initialFocusRef?: RefObject<HTMLElement | null>;
  returnFocusRef?: RefObject<HTMLElement | null>;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
}

const focusableSelector = 'button, input, select, textarea, a[href], [tabindex]';
function focusableElements(dialog: HTMLDialogElement): HTMLElement[] {
  return Array.from(dialog.querySelectorAll<HTMLElement>(focusableSelector)).filter((element) => {
    const style = window.getComputedStyle(element);
    return !element.matches(':disabled, [hidden], [type="hidden"]') && element.tabIndex >= 0 && !element.closest('[hidden], [inert]')
      && style.display !== 'none' && style.visibility !== 'hidden';
  });
}

/** Render inside .app, never in a body portal, so native top-layer UI inherits theme. */
export function AdminDialog({ open, title, description, children, actions, busy = false, onCancel, onSubmit,
  initialFocusRef, returnFocusRef, fallbackFocusRef }: AdminDialogProps) {
  const id = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const inFlight = useRef(false);
  const generation = useRef(0);
  const latest = useRef({ busy, onCancel, initialFocusRef, returnFocusRef, fallbackFocusRef });
  latest.current = { busy: busy || submitting, onCancel, initialFocusRef, returnFocusRef, fallbackFocusRef };
  const locked = busy || submitting;

  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const epoch = ++generation.current;
    const activeElement = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // StrictMode may re-open before deferred focus restoration from its first cleanup.
    if (activeElement && !dialog.contains(activeElement) && activeElement !== document.body) triggerRef.current = activeElement;
    const trigger = triggerRef.current;
    const app = dialog.closest('.app');
    setSubmitError('');
    if (!dialog.open) dialog.showModal();
    const requested = latest.current.initialFocusRef?.current;
    const radio = dialog.querySelector<HTMLInputElement>('input[type="radio"]:not(:disabled)');
    // No automatic focus on a destructive submit button.
    const initial = requested && dialog.contains(requested) && !requested.matches(':disabled') ? requested : radio || headingRef.current;
    initial?.focus();
    const containFocus = (event: FocusEvent) => {
      if (dialog.open && event.target instanceof Node && !dialog.contains(event.target)) headingRef.current?.focus();
    };
    document.addEventListener('focusin', containFocus);
    return () => {
      document.removeEventListener('focusin', containFocus);
      if (dialog.open) dialog.close();
      // Defer until removed triggers/updated heading refs have settled; cancel StrictMode's stale cleanup.
      queueMicrotask(() => {
        if (generation.current !== epoch || dialog.open) return;
        const explicit = latest.current.returnFocusRef?.current;
        const fallback = latest.current.fallbackFocusRef?.current;
        const target = [explicit, trigger, fallback].find((element) => element?.isConnected && !element.matches(':disabled, [hidden]') && !element.closest('[hidden], [inert]'))
          || Array.from(app?.querySelectorAll<HTMLElement>('main h1, main h2, main h3, main, [role="main"]') || []).find((element) => element.isConnected && !element.closest('[hidden], [inert]'));
        if (target) {
          if (!target.hasAttribute('tabindex') && !target.matches('button, input, select, textarea, a[href]')) target.setAttribute('tabindex', '-1');
          target.focus();
        }
      });
    };
  }, [open]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (latest.current.busy || inFlight.current || !onSubmit) return;
    inFlight.current = true; setSubmitting(true); setSubmitError('');
    try { await onSubmit(); }
    catch { if (mounted.current) setSubmitError('Chưa thể hoàn tất yêu cầu. Hãy thử lại.'); }
    finally { inFlight.current = false; if (mounted.current) setSubmitting(false); }
  }

  return <dialog ref={dialogRef} className="admin-dialog" aria-labelledby={`${id}-title`} aria-describedby={description ? `${id}-description` : undefined}
    aria-busy={locked} onCancel={(event) => {
      event.preventDefault();
      if (!latest.current.busy && !inFlight.current) latest.current.onCancel();
    }} onKeyDown={(event) => {
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation();
        if (!latest.current.busy && !inFlight.current) latest.current.onCancel();
      }
      if (event.key !== 'Tab') return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const elements = focusableElements(dialog);
      const first = elements[0]; const last = elements[elements.length - 1];
      if (!first) { event.preventDefault(); headingRef.current?.focus(); return; }
      if (event.shiftKey && (document.activeElement === first || !elements.includes(document.activeElement as HTMLElement))) {
        event.preventDefault(); last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !elements.includes(document.activeElement as HTMLElement))) {
        event.preventDefault(); first.focus();
      }
    }}>
    <form onSubmit={(event) => { void submit(event); }}>
      <h2 ref={headingRef} id={`${id}-title`} tabIndex={-1}>{title}</h2>
      {description && <div className="admin-dialog-description" id={`${id}-description`}>{description}</div>}
      <fieldset className="admin-dialog-fields" disabled={locked}>{children}</fieldset>
      {submitError && <p role="alert">{submitError}</p>}
      <fieldset className="admin-dialog-actions" disabled={locked}>{actions}</fieldset>
    </form>
  </dialog>;
}
