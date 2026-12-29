export function BrandMark(props: { className?: string; framed?: boolean }) {
  if (props.framed) {
    return (
      <svg
        viewBox="0 0 32 32"
        fill="none"
        className={props.className || 'h-5 w-5 shrink-0'}
        aria-hidden="true"
        data-brand-mark="glass-cloud-01"
      >
        <defs>
          <linearGradient
            id="sa-bg-pearl"
            x1="16"
            y1="0"
            x2="16"
            y2="32"
            gradientUnits="userSpaceOnUse"
          >
            <stop offset="0%" stopColor="#FFFFFF" />
            <stop offset="100%" stopColor="#EAEFF7" />
          </linearGradient>
          <radialGradient id="sa-cloud-glass" cx="38%" cy="28%" r="72%">
            <stop offset="0%" stopColor="#A6B7FF" />
            <stop offset="45%" stopColor="#5D6EE8" />
            <stop offset="100%" stopColor="#3B45B5" />
          </radialGradient>
        </defs>
        <rect width="32" height="32" rx="8" fill="url(#sa-bg-pearl)" />
        <rect
          x="0.5"
          y="0.5"
          width="31"
          height="31"
          rx="7.5"
          stroke="#D5DCEB"
          strokeOpacity="0.9"
        />
        <path
          d="M10.4 22.1h11.1c2.5 0 4.4-1.8 4.4-4.1 0-2.1-1.6-3.8-3.7-4-.7-2.6-3.1-4.5-6-4.5-3.1 0-5.6 2.1-6.1 4.9-2.3.3-4 2-4 4.1 0 2.1 1.9 3.6 4.3 3.6Z"
          fill="url(#sa-cloud-glass)"
        />
      </svg>
    )
  }
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      className={props.className || 'h-4.5 w-4.5 shrink-0'}
      aria-hidden="true"
      data-brand-mark="glass-cloud-01"
    >
      <path
        d="M7.5 18.25h9.25a4.1 4.1 0 0 0 .78-8.12A5.65 5.65 0 0 0 6.72 9.48a3.65 3.65 0 0 0 .78 8.77Z"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}
