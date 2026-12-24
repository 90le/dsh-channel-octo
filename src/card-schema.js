export const CARD_VERSION = '1.5'
export const DISPLAY_PROFILE = 'octo/v1'
export const INTERACTIVE_PROFILE = 'octo/v2'

export const utf8Bytes = value => Buffer.byteLength(value, 'utf8')

export const isPlainRecord = value => value !== null && typeof value === 'object'
  && [Object.prototype, null].includes(Object.getPrototypeOf(value))

// Octo TextBlock and Input.label use Markdown. Do not let untrusted text supply link syntax or HTML.
export const escapeCardMarkdown = value => value.replace(/[\\[\]<>]/g, '\\$&')
export const escapeCardReviewText = value => value
  .replace(/[\\[\]<>*_~#!|&()+.:{}^-]/g, '\\$&')
  .replaceAll('\x60', '\\\x60')
