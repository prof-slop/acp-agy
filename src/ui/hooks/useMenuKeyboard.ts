import { useEffect, useRef } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { nextIndex } from './menuNav';

const MENU_ITEM_SELECTOR = '[role="menuitem"], [role="menuitemradio"]';
// Dialog popovers (forms) mark arrow-navigable buttons with data-nav-item instead of menu roles.
const DIALOG_ITEM_SELECTOR = '[data-nav-item]';
const ACTIVE_SELECTOR = '[aria-checked="true"], [data-active="true"]';

function isTextEntry(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable;
}

function isDisabled(el: HTMLElement): boolean {
  return (el as HTMLButtonElement).disabled === true || el.getAttribute('aria-disabled') === 'true';
}

/**
 * Shared menu behaviour for popovers (#22).
 *
 * Usage:
 *   const m = useMenuKeyboard({ open, onClose });
 *   <button {...m.triggerProps} />
 *   {open && <div {...m.menuProps}> <button role="menuitem" /> ... </div>}
 *
 * - triggerProps: ref, aria-haspopup=kind ("menu" | "dialog"), aria-expanded
 * - menuProps: ref, role=kind, onKeyDown (ArrowUp/Down/Home/End, Tab)
 * - On open, focuses a dialog's search input, the active ([aria-checked=true] / [data-active=true]) or first enabled item,
 *   else the first input, else the popover itself.
 * - Escape (document-level while open) closes and returns focus to the trigger.
 * - Tab closes, returning focus to the trigger so the natural tab order continues.
 * - Arrow/Home/End are ignored while typing in an input/textarea inside the menu.
 * - Enter/Space activate the focused item natively (items are real buttons).
 */
export function useMenuKeyboard({
  open,
  onClose,
  closeOnTab = true,
  kind = 'menu',
}: {
  open: boolean;
  onClose: () => void;
  /** Set false for menus holding a form (workspace popover) so Tab moves between its controls. */
  closeOnTab?: boolean;
  /**
   * 'menu' (default) for plain option lists. 'dialog' for popovers holding form controls
   * (workspace path input): role="dialog", aria-haspopup="dialog", items found via data-nav-item.
   */
  kind?: 'menu' | 'dialog';
}) {
  const itemSelector = kind === 'dialog' ? DIALOG_ITEM_SELECTOR : MENU_ITEM_SELECTOR;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const getItems = (): HTMLElement[] =>
    menuRef.current ? Array.from(menuRef.current.querySelectorAll<HTMLElement>(itemSelector)) : [];

  useEffect(() => {
    if (!open) return;
    const items = getItems().filter((el) => !isDisabled(el));
    // With no nav items (e.g. workspace dialog without recents), focus the first input or the
    // popover itself so focus never stays on the trigger outside the dialog (#26).
    const firstInput = menuRef.current?.querySelector<HTMLElement>('input:not([disabled])');
    const target =
      (kind === 'dialog' && menuRef.current?.querySelector<HTMLElement>('input[type="search"]:not([disabled])')) ||
      items.find((el) => el.matches(ACTIVE_SELECTOR)) ||
      // #174: form dialogs (the workspace path popover) start in their input,
      // not on the first toggle row below it.
      (kind === 'dialog' ? firstInput : undefined) ||
      items[0] ||
      firstInput ||
      menuRef.current;
    target?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      onCloseRef.current();
      triggerRef.current?.focus();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (e.key === 'Tab') {
      if (!closeOnTab) return;
      triggerRef.current?.focus();
      onCloseRef.current();
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    if (isTextEntry(e.target)) return;
    const items = getItems();
    const current = items.findIndex((el) => el === document.activeElement);
    const next = nextIndex(current, e.key, items.length, items.map(isDisabled));
    if (next < 0) return;
    e.preventDefault();
    items[next]?.focus();
  };

  return {
    triggerRef,
    menuRef,
    triggerProps: {
      ref: triggerRef,
      'aria-haspopup': kind,
      'aria-expanded': open,
    },
    menuProps: {
      ref: menuRef,
      role: kind,
      tabIndex: -1,
      onKeyDown,
    },
  };
}
