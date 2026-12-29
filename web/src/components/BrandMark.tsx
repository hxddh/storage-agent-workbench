export function BrandMark(props: { className?: string; framed?: boolean }) {
  if (props.framed) {
    return (
      <svg
        viewBox="0 0 32 32"
        fill="none"
        className={props.className || 'h-5 w-5 shrink-0'}
        aria-hidden="true"
        data-brand-mark="design-d"
      >
        <rect width="32" height="32" rx="8" fill="#0E0F12" />
        <g transform="translate(4 4)">
          <rect x="3.4" y="9.8" width="12.6" height="3.6" rx="1.8" fill="#F5F5F5" />
          <rect x="7.8" y="15.4" width="12.6" height="3.6" rx="1.8" fill="#F5F5F5" />
          <circle cx="18.6" cy="6.8" r="1.9" fill="#F5F5F5" />
        </g>
      </svg>
    )
  }
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      className={props.className || 'h-4.5 w-4.5 shrink-0'}
      aria-hidden="true"
      data-brand-mark="design-d"
    >
      <rect x="3.4" y="9.8" width="12.6" height="3.6" rx="1.8" fill="currentColor" />
      <rect x="7.8" y="15.4" width="12.6" height="3.6" rx="1.8" fill="currentColor" />
      <circle cx="18.6" cy="6.8" r="1.9" fill="currentColor" />
    </svg>
  )
}
