/**
 * Phase 0 v3.0 lazy-loaded Octo Studio chunk stub.
 * Replaced by full 4-view React TSX Studio in Phase 4.
 */
import './styles/tokens.css'
import type { OverviewResponse } from '../contracts/index.ts'

export interface StudioProps {
  readonly data: OverviewResponse
  readonly lang: 'zh' | 'en'
}

export function OctoStudio({ lang }: StudioProps) {
  return (
    <div className="dsho-v3-studio" data-octo-studio="v3">
      <h1>{lang === 'zh' ? 'Octo 工作台 v3' : 'Octo Studio v3'}</h1>
    </div>
  )
}
