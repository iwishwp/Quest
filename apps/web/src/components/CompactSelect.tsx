import { Check, ChevronDown } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';

export interface SelectOption {
  value: string;
  label: string;
  icon?: ReactNode;
  badge?: string;
  description?: string;
}

interface CompactSelectProps {
  ariaLabel: string;
  value: string;
  displayLabel: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  icon?: ReactNode;
  variant?: 'pill' | 'field';
  placement?: 'top' | 'bottom';
  accent?: boolean;
  disabled?: boolean;
  title?: string;
  menuMinWidth?: string;
}

export function CompactSelect({
  ariaLabel,
  value,
  displayLabel,
  options,
  onChange,
  icon,
  variant = 'pill',
  placement = 'top',
  accent = false,
  disabled = false,
  title,
  menuMinWidth = 'min-w-[180px]',
}: CompactSelectProps) {
  const [open, setOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState(-1);
  const highlightedRef = useRef(-1);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const optionsRef = useRef(options);
  const valueRef = useRef(value);
  const onChangeRef = useRef(onChange);

  optionsRef.current = options;
  valueRef.current = value;
  onChangeRef.current = onChange;

  const selectedIndex = options.findIndex((o) => o.value === value);

  const updateHighlight = (next: number) => {
    highlightedRef.current = next;
    setHighlightedIndex(next);
  };

  const openMenu = (initialIndex?: number) => {
    if (disabled || options.length === 0) return;
    const idx =
      initialIndex !== undefined
        ? initialIndex
        : selectedIndex >= 0
          ? selectedIndex
          : 0;
    updateHighlight(idx);
    setOpen(true);
  };

  const selectByIndex = (idx: number) => {
    const opt = optionsRef.current[idx];
    if (!opt) return;
    setOpen(false);
    triggerRef.current?.focus();
    if (opt.value !== valueRef.current) {
      onChangeRef.current(opt.value);
    }
  };

  useEffect(() => {
    if (!open || highlightedIndex < 0) return;
    optionRefs.current[highlightedIndex]?.scrollIntoView({ block: 'nearest' });
  }, [open, highlightedIndex]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      const len = optionsRef.current.length;
      if (len === 0) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        const prev = highlightedRef.current;
        updateHighlight(prev < 0 ? 0 : (prev + 1) % len);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        const prev = highlightedRef.current;
        updateHighlight(prev < 0 ? len - 1 : (prev - 1 + len) % len);
        return;
      }
      if (e.key === 'Home') {
        e.preventDefault();
        e.stopPropagation();
        updateHighlight(0);
        return;
      }
      if (e.key === 'End') {
        e.preventDefault();
        e.stopPropagation();
        updateHighlight(len - 1);
        return;
      }
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        const idx = highlightedRef.current >= 0 ? highlightedRef.current : 0;
        selectByIndex(idx);
        return;
      }
      if (e.key === 'Tab') {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open]);

  const triggerClass =
    variant === 'field'
      ? 'w-full flex items-center justify-between gap-2 border border-divider rounded-md px-3 py-1.5 text-sm bg-surface-bg text-content-primary hover:border-content-secondary/40 transition-colors focus:outline-none focus:ring-1 focus:ring-content-primary/20 disabled:opacity-50'
      : `inline-flex items-center gap-1.5 h-7 px-2.5 rounded-btn text-xs border transition-colors focus:outline-none focus-visible:ring-1 focus-visible:ring-content-primary/25 disabled:opacity-50 ${
          accent
            ? 'bg-brand-subtle border-brand/20 text-content-primary font-medium hover:border-brand/35'
            : 'bg-surface-subtle/75 border-divider/80 text-content-secondary hover:text-content-primary hover:bg-surface-selected/70'
        }`;

  const menuPositionClass =
    placement === 'top' ? 'bottom-full mb-1.5' : 'top-full mt-1.5';

  return (
    <div ref={rootRef} className={variant === 'field' ? 'relative w-full' : 'relative inline-block'}>
      <button
        ref={triggerRef}
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        title={title}
        onClick={() => (open ? setOpen(false) : openMenu())}
        onKeyDown={(e) => {
          if (open) return;
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            openMenu(selectedIndex >= 0 ? selectedIndex : 0);
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            openMenu(selectedIndex >= 0 ? selectedIndex : Math.max(options.length - 1, 0));
          }
        }}
        className={triggerClass}
      >
        <span className="flex items-center gap-1.5 min-w-0">
          {icon ? <span className="shrink-0 opacity-75">{icon}</span> : null}
          <span className="truncate">{displayLabel}</span>
        </span>
        <ChevronDown
          className={`w-3.5 h-3.5 shrink-0 text-content-tertiary transition-transform duration-150 ${
            open ? 'rotate-180' : ''
          }`}
        />
      </button>

      {open ? (
        <div
          role="listbox"
          aria-label={ariaLabel}
          className={`absolute left-0 ${menuPositionClass} ${menuMinWidth} max-w-[280px] max-h-64 overflow-y-auto bg-surface-card border border-divider rounded-card shadow-lg py-1 z-50 flex flex-col gap-0.5`}
        >
          {options.map((opt, idx) => {
            const active = opt.value === value;
            const highlighted = idx === highlightedIndex;
            return (
              <button
                key={opt.value || '__default__'}
                ref={(el) => {
                  optionRefs.current[idx] = el;
                }}
                type="button"
                role="option"
                aria-selected={active}
                data-highlighted={highlighted ? 'true' : undefined}
                onMouseEnter={() => updateHighlight(idx)}
                onClick={() => selectByIndex(idx)}
                className={`mx-1 px-2.5 py-1.5 rounded-md text-left flex items-center justify-between gap-2.5 transition-colors ${
                  highlighted
                    ? 'bg-surface-selected text-content-primary'
                    : active
                      ? 'bg-surface-subtle text-content-primary'
                      : 'text-content-secondary hover:bg-surface-subtle/70 hover:text-content-primary'
                } ${active ? 'font-medium' : ''}`}
              >
                <div className="min-w-0 flex items-center gap-2">
                  {opt.icon ? <span className="shrink-0 flex items-center">{opt.icon}</span> : null}
                  <div className="min-w-0 flex flex-col">
                    <span className="text-xs truncate">{opt.label}</span>
                    {opt.description ? (
                      <span className="text-[10px] text-content-tertiary truncate">{opt.description}</span>
                    ) : null}
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {opt.badge ? (
                    <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-surface-bg/80 text-content-tertiary border border-divider/70">
                      {opt.badge}
                    </span>
                  ) : null}
                  {active ? <Check className="w-3.5 h-3.5 text-brand" /> : <span className="w-3.5" />}
                </div>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
