import { useEffect, useId, type ButtonHTMLAttributes, type ReactNode } from 'react'

export type Tone = 'neutral' | 'good' | 'warn' | 'bad' | 'accent'

function toneClass(tone: Tone | undefined): string {
  if (!tone || tone === 'neutral') return ''
  return `dsho-v3-tone-${tone}`
}

export function OctoMark({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="10" r="6" stroke="currentColor" strokeWidth="1.9" />
      <circle cx="10" cy="9.5" r="1.1" fill="currentColor" />
      <circle cx="14" cy="9.5" r="1.1" fill="currentColor" />
      <path d="M7.2 14.5c-1.4 1.3-1.8 3.2-1.2 4.5M10 15.8c-.4 1.5-.3 3.2.2 4.4M14 15.8c.4 1.5.3 3.2-.2 4.4M16.8 14.5c1.4 1.3 1.8 3.2 1.2 4.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  )
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'default' | 'primary' | 'ghost' | 'danger'
  size?: 'sm' | 'md'
}

export function Button({
  variant = 'default',
  size = 'md',
  className = '',
  type = 'button',
  ...rest
}: ButtonProps) {
  const classes = [
    'dsho-v3-btn',
    size === 'sm' ? 'dsho-v3-btn-sm' : '',
    variant === 'primary' ? 'dsho-v3-btn-primary' : '',
    variant === 'ghost' ? 'dsho-v3-btn-ghost' : '',
    variant === 'danger' ? 'dsho-v3-btn-danger' : '',
    className,
  ].filter(Boolean).join(' ')
  return <button type={type} className={classes} {...rest} />
}

export function Badge({
  tone = 'neutral',
  dot = true,
  className = '',
  children,
}: {
  tone?: Tone
  dot?: boolean
  className?: string
  children: ReactNode
}) {
  const classes = ['dsho-v3-badge', toneClass(tone), className].filter(Boolean).join(' ')
  return (
    <span className={classes}>
      {dot && <span className="dsho-v3-badge-dot" aria-hidden="true" />}
      {children}
    </span>
  )
}

export function Pill({
  tone = 'neutral',
  onClick,
  title,
  children,
}: {
  tone?: Tone
  onClick?: () => void
  title?: string
  children: ReactNode
}) {
  if (onClick) {
    return (
      <button
        type="button"
        className={`dsho-v3-pill dsho-v3-pill-btn ${toneClass(tone)}`}
        onClick={onClick}
        title={title}
      >
        {children}
      </button>
    )
  }
  return (
    <span className={`dsho-v3-pill ${toneClass(tone)}`} title={title}>
      {children}
    </span>
  )
}

export function Notice({
  tone = 'info',
  children,
  action,
}: {
  tone?: 'info' | 'good' | 'warn' | 'bad'
  children: ReactNode
  action?: ReactNode
}) {
  return (
    <div className="dsho-v3-notice" data-tone={tone} role={tone === 'bad' ? 'alert' : 'status'}>
      <span>{children}</span>
      {action && <span>{action}</span>}
    </div>
  )
}

export function StatCard({
  label,
  value,
  sub,
  tone = 'neutral',
  onClick,
}: {
  label: string
  value: string | number
  sub?: string
  tone?: Tone
  onClick?: () => void
}) {
  if (onClick) {
    return (
      <button type="button" className="dsho-v3-stat" data-tone={tone} onClick={onClick}>
        <span className="dsho-v3-stat-label">{label}</span>
        <span className="dsho-v3-stat-value">{value}</span>
        {sub && <span className="dsho-v3-stat-sub">{sub}</span>}
      </button>
    )
  }
  return (
    <div className="dsho-v3-stat" data-tone={tone}>
      <span className="dsho-v3-stat-label">{label}</span>
      <span className="dsho-v3-stat-value">{value}</span>
      {sub && <span className="dsho-v3-stat-sub">{sub}</span>}
    </div>
  )
}

export function SectionHeader({
  title,
  subtitle,
  actions,
}: {
  title: string
  subtitle?: string
  actions?: ReactNode
}) {
  return (
    <div className="dsho-v3-section-header">
      <div>
        <h3>{title}</h3>
        {subtitle && <p>{subtitle}</p>}
      </div>
      {actions && <div className="dsho-v3-section-actions">{actions}</div>}
    </div>
  )
}

export interface ChoiceOption<T extends string> {
  readonly value: T
  readonly title: string
  readonly description: string
  readonly badge?: string
  readonly disabled?: boolean
}

export function ChoiceCards<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled = false,
}: {
  label: string
  value: T
  options: readonly ChoiceOption<T>[]
  onChange: (next: T) => void
  disabled?: boolean
}) {
  return (
    <div className="dsho-v3-stack">
      <div className="dsho-v3-field-label">{label}</div>
      <div className="dsho-v3-choices" role="radiogroup" aria-label={label}>
        {options.map((opt) => {
          const selected = opt.value === value
          const isDisabled = disabled || opt.disabled === true
          return (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={isDisabled}
              className="dsho-v3-choice"
              onClick={() => onChange(opt.value)}
            >
              <span className="dsho-v3-choice-title">
                <span>{opt.title}</span>
                {opt.badge && <Pill tone={selected ? 'accent' : 'neutral'}>{opt.badge}</Pill>}
              </span>
              <span className="dsho-v3-choice-desc">{opt.description}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

export function StepItem({
  index,
  done,
  title,
  description,
  action,
}: {
  index: number
  done: boolean
  title: string
  description: string
  action?: ReactNode
}) {
  return (
    <div className="dsho-v3-step" data-done={done ? 'true' : 'false'}>
      <div className="dsho-v3-step-index" aria-hidden="true">
        {done ? '✓' : index}
      </div>
      <div className="dsho-v3-step-body">
        <div className="dsho-v3-step-title">{title}</div>
        <div className="dsho-v3-step-desc">{description}</div>
      </div>
      {action && <div>{action}</div>}
    </div>
  )
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string
  description: string
  action?: ReactNode
}) {
  return (
    <div className="dsho-v3-empty">
      <div className="dsho-v3-empty-title">{title}</div>
      <div className="dsho-v3-empty-desc">{description}</div>
      {action}
    </div>
  )
}

export function Field({
  label,
  htmlFor,
  hint,
  error,
  trailing,
  children,
}: {
  label: string
  htmlFor?: string
  hint?: string
  error?: string | null
  trailing?: ReactNode
  children: ReactNode
}) {
  return (
    <div className="dsho-v3-field">
      <div className="dsho-v3-field-label">
        <label htmlFor={htmlFor}>{label}</label>
        {trailing}
      </div>
      {children}
      {hint && <span className="dsho-v3-field-hint">{hint}</span>}
      {error && <span className="dsho-v3-field-error">{error}</span>}
    </div>
  )
}

export function Modal({
  open,
  title,
  onClose,
  closeLabel = 'Close',
  footer,
  children,
}: {
  open: boolean
  title: string
  onClose: () => void
  closeLabel?: string
  footer?: ReactNode
  children: ReactNode
}) {
  const titleId = useId()

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

  if (!open) return null

  return (
    <div
      className="dsho-v3-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        className="dsho-v3-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <div className="dsho-v3-modal-header">
          <h2 id={titleId} style={{ fontSize: 16 }}>{title}</h2>
          <Button variant="ghost" size="sm" onClick={onClose} aria-label={closeLabel}>
            {closeLabel}
          </Button>
        </div>
        <div className="dsho-v3-modal-body">{children}</div>
        {footer && <div className="dsho-v3-modal-footer">{footer}</div>}
      </div>
    </div>
  )
}
