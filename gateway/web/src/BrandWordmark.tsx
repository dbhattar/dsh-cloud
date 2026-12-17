interface BrandWordmarkProps { size?: number | undefined; className?: string | undefined; collapseOnPhone?: boolean | undefined }

/**
 * The service mark: the icon (rendered by scripts/render-branding.sh, served from /gw/assets/) and the name as live text.
 * @param props.size - icon height in px, and the text follows it (default 24).
 * @param props.className - extra class for layout placement.
 * @param props.collapseOnPhone - show only the icon on a narrow screen (the name stays in the page for screen readers).
 */
export function BrandWordmark({ size = 24, className, collapseOnPhone }: BrandWordmarkProps) {
  return (
    <span className={[className, collapseOnPhone ? 'gw-brand-collapse' : ''].filter(Boolean).join(' ') || undefined} style={{ display: 'inline-flex', alignItems: 'center', gap: Math.round(size / 3), lineHeight: 1 }}>
      <img src="/gw/assets/brand-icon.png" width={size} height={size} alt="" style={{ borderRadius: Math.round(size / 5) }} />
      <span className="gw-brand-text" style={{ fontFamily: 'var(--gw-font-display)', fontWeight: 700, fontSize: Math.round(size * 0.8), letterSpacing: '-0.02em' }}>Framewrite <span style={{ fontWeight: 600, color: 'var(--dsw-alias-brand-primary)' }}>Workspace</span></span>
    </span>
  );
}
