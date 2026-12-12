import { Plus, X } from 'lucide-react';
import { useState } from 'react';

export const DEFAULT_TAG_PRESETS = ['需求', '开发', '评审', '调研', '修复'];

interface TagPickerProps {
  tags: string[];
  onChange: (next: string[]) => void;
}

export function TagPicker({ tags, onChange }: TagPickerProps) {
  const [custom, setCustom] = useState('');

  const toggle = (tag: string) => {
    if (tags.includes(tag)) {
      onChange(tags.filter((t) => t !== tag));
    } else {
      onChange([...tags, tag]);
    }
  };

  const addCustom = () => {
    const clean = custom.trim();
    if (!clean) return;
    if (!tags.includes(clean)) onChange([...tags, clean]);
    setCustom('');
  };

  const customTags = tags.filter((t) => !DEFAULT_TAG_PRESETS.includes(t));

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-1.5">
        {DEFAULT_TAG_PRESETS.map((preset) => {
          const active = tags.includes(preset);
          return (
            <button
              key={preset}
              type="button"
              onClick={() => toggle(preset)}
              className={`px-2.5 py-1 rounded-md text-xs border border-divider ${
                active
                  ? 'bg-brand-subtle text-content-primary font-medium'
                  : 'bg-surface-subtle text-content-secondary hover:text-content-primary'
              }`}
            >
              {preset}
            </button>
          );
        })}
        {customTags.map((tag) => (
          <span
            key={tag}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs bg-brand-subtle text-content-primary font-medium border border-divider"
          >
            <span>{tag}</span>
            <button
              type="button"
              onClick={() => toggle(tag)}
              className="text-content-secondary hover:text-content-primary"
              aria-label={`移除标签 ${tag}`}
            >
              <X className="w-3 h-3" />
            </button>
          </span>
        ))}
      </div>
      <div className="flex items-center gap-1.5">
        <input
          value={custom}
          onChange={(e) => setCustom(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              addCustom();
            }
          }}
          placeholder="输入自定义标签后回车添加…"
          className="flex-1 border border-divider rounded-md px-2.5 py-1 text-xs bg-surface-bg text-content-primary placeholder:text-content-tertiary focus:outline-none focus:ring-1 focus:ring-content-primary/20"
        />
        <button
          type="button"
          onClick={addCustom}
          disabled={!custom.trim()}
          className="flex items-center gap-1 border border-divider rounded-btn px-2.5 py-1 text-xs text-content-secondary hover:text-content-primary disabled:opacity-40"
        >
          <Plus className="w-3 h-3" />
          <span>添加</span>
        </button>
      </div>
    </div>
  );
}
