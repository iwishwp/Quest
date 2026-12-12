/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        'surface-bg': 'rgb(var(--surface-bg) / <alpha-value>)',
        'surface-panel': 'rgb(var(--surface-panel) / <alpha-value>)',
        'surface-card': 'rgb(var(--surface-card) / <alpha-value>)',
        'surface-inset': 'rgb(var(--surface-inset) / <alpha-value>)',
        'surface-well': 'rgb(var(--surface-well) / <alpha-value>)',
        'surface-subtle': 'rgb(var(--surface-subtle) / <alpha-value>)',
        'surface-selected': 'rgb(var(--surface-selected) / <alpha-value>)',
        'surface-chrome': 'rgb(var(--surface-chrome) / <alpha-value>)',
        'surface-code': 'rgb(var(--surface-code) / <alpha-value>)',
        'content-primary': 'rgb(var(--content-primary) / <alpha-value>)',
        'content-secondary': 'rgb(var(--content-secondary) / <alpha-value>)',
        'content-tertiary': 'rgb(var(--content-tertiary) / <alpha-value>)',
        divider: 'rgb(var(--divider) / <alpha-value>)',
        brand: 'rgb(var(--brand) / <alpha-value>)',
        'brand-subtle': 'var(--brand-subtle)',
        success: 'rgb(var(--success) / <alpha-value>)',
        danger: 'rgb(var(--danger) / <alpha-value>)',
        'danger-light': 'var(--danger-light)',
        info: 'rgb(var(--info) / <alpha-value>)',
        accent: 'rgb(var(--accent) / <alpha-value>)',
      },
      borderRadius: {
        card: '12px',
        bubble: '12px',
        btn: '8px',
        md: '6px',
      },
      fontFamily: {
        sans: ['"PingFang SC"', 'Inter', 'system-ui', '"Noto Sans CJK SC"', 'sans-serif'],
        serif: ['Georgia', '"Songti SC"', '"Noto Serif CJK SC"', 'serif'],
        mono: ['"JetBrains Mono"', '"SF Mono"', 'Menlo', 'Consolas', 'monospace'],
      },
    },
  },
  plugins: [],
};
