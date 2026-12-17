import { useEffect, useId, useRef, type ReactNode } from 'react';
import styles from './Modal.module.css';

/** Sent on `window` when something takes over the screen (a dialog opens), so open menus and panels close instead of staying behind it. */
export const DISMISS_POPUPS = 'gw-dismiss-popups';

/**
 * A dialog over the page, so opening a form never moves what is behind it. Escape and a click outside close it; Tab stays inside it;
 * focus goes back to what had it when it closes. `wide` is for text-heavy dialogs; `dismissOnOutsideClick={false}` keeps a dialog open on a stray tap. The first field with `autoFocus` in the children takes focus.
 */
export function Modal({ title, onClose, children, wide = false, dismissOnOutsideClick = true }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean; dismissOnOutsideClick?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const titleId = useId();
  // Taken while rendering, before an autoFocus field inside takes focus at mount: this is what had focus when the dialog was asked for.
  const opener = useRef<HTMLElement | null>(typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null));
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const focusable = () => [...(box.current?.querySelectorAll<HTMLElement>('input, button, textarea, select, a[href], [tabindex]:not([tabindex="-1"])') ?? [])].filter((e) => !(e as HTMLButtonElement).disabled);
    if (!box.current?.contains(document.activeElement)) focusable()[0]?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); close.current(); return; }
      if (e.key !== 'Tab') return;
      const items = focusable();
      if (items.length === 0) return;
      const first = items[0]!, last = items[items.length - 1]!;
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.removeEventListener('keydown', onKey); document.body.style.overflow = overflow; opener.current?.focus?.(); };
  }, []);
  return (
    <div className={styles.overlay} onMouseDown={(e) => { if (dismissOnOutsideClick && e.target === e.currentTarget) onClose(); }}>
      <div className={wide ? `${styles.dialog} ${styles.wide}` : styles.dialog} role="dialog" aria-modal="true" aria-labelledby={titleId} ref={box}>
        <h2 id={titleId} className={styles.title}>{title}</h2>
        {children}
      </div>
    </div>
  );
}
