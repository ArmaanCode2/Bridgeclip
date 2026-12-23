// Which web addresses the assistant may open without asking (BUG-257). A page can tell the model to open
// an address with text from the user's Library in it, and just opening it hands that text over. So only
// whole addresses that the user wrote in the chat, or that a web search returned, are opened at once.

/** What two spellings of one address have in common; null when it is no plain web address. */
export function addressKey(url: string): string | null {
  try {
    const { protocol, username, password, host, pathname, search } = new URL(url)
    if ((protocol !== 'http:' && protocol !== 'https:') || username || password) return null
    return `${host.replace(/^www\./, '')}${pathname.replace(/\/$/, '')}${search}`
  } catch {
    return null
  }
}

const WRITTEN = /(?<![\p{L}\p{N}-])(?:https?:\/\/)?(?:[\p{L}\p{N}-]+\.)+[\p{L}]{2,}(?::\d{1,5})?(?:[/?][^\s<>"'`]*)?/giu

/** The addresses written in a text, with or without https://, without the punctuation after them. */
export function addressKeysIn(text: string): string[] {
  return (text.match(WRITTEN) ?? []).flatMap((found) => {
    const address = found.replace(/[.,;:!?)\]}*_]+$/, '')
    return addressKey(/^https?:\/\//i.test(address) ? address : `https://${address}`) ?? []
  })
}
