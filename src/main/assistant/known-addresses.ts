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

const WRITTEN = /(?<![\p{L}\p{N}-])(?:https?:\/\/)?(?:[\p{L}\p{N}-]+\.)+[\p{L}]{2,}(?::\d{1,5})?(?:[/?](?:[^\s<>"'`]|'(?=[\p{L}\p{N}]))*)?/giu

/**
 * The addresses written in a text, with or without https://. What ends one can be part of it ("…/Mercury_(planet)")
 * or the sentence's own ("see a.example/x)."), so it counts with and without each sign at its end.
 */
export function addressKeysIn(text: string): string[] {
  const keys = new Set<string>()
  for (const found of text.match(WRITTEN) ?? []) {
    const bare = found.replace(/[.,;:!?)\]}*_]+$/, '')
    // A few signs are enough for a real address; a text full of them must not take long.
    for (let end = Math.min(found.length, bare.length + 5); end >= bare.length; end--) {
      const address = found.slice(0, end)
      const key = addressKey(/^https?:\/\//i.test(address) ? address : `https://${address}`)
      if (key) keys.add(key)
    }
  }
  return [...keys]
}
