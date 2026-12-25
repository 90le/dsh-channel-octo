import { zh, type I18nKey } from './zh.ts'
import { en } from './en.ts'

export type { I18nKey }
export type Lang = 'zh' | 'en'

export const dictionaries: Record<Lang, Record<I18nKey, string>> = { zh, en }

export function detectLang(locale?: string | null): Lang {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

export function translate(
  lang: Lang,
  key: I18nKey,
  vars?: Record<string, string | number>,
): string {
  const dict = dictionaries[lang]
  const raw = dict[key]
  if (!vars) return raw
  return raw.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name: string) => {
    const val = vars[name]
    return val === undefined ? match : String(val)
  })
}

export type Translator = (key: I18nKey, vars?: Record<string, string | number>) => string

export function makeTranslator(lang: Lang): Translator {
  return (key, vars) => translate(lang, key, vars)
}

export function errorText(t: Translator, code: string): string {
  const key = `err_${code}` as I18nKey
  if (Object.hasOwn(zh, key)) return t(key)
  return t('err_generic', { code })
}
