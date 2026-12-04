export function Logo({ small }: { small?: boolean }) {
  return (
    <span className="flex items-center gap-2">
      <svg viewBox="0 0 32 32" className={small ? 'w-7 h-7' : 'w-9 h-9'} aria-hidden>
        <rect width="32" height="32" rx="8" fill="#10b981" />
        <path d="M16 6 L24 18 H19 L23 25 H9 L13 18 H8 Z" fill="#052e1f" />
        <circle cx="24.5" cy="8" r="2.5" fill="#ecfdf5" />
      </svg>
      <span className={`font-bold tracking-tight ${small ? 'text-base' : 'text-lg'} text-white`}>Canopy<span className="text-emerald-400">Watch</span></span>
    </span>
  );
}
