/** Parse locally. The canonical URL is for the person importing their own data. */
export function parseImdbProfile(input: unknown) {
  if (typeof input !== 'string' || input.length > 2048) return null
  const value = input.trim().split(/[?#]/, 1)[0] ?? ''
  const path = /^(?:https?:\/\/)?(?:(?:www|m)\.)?imdb\.com\/user\/([^/]+)(?:\/ratings)?\/?$/i.exec(value)
  const id = path?.[1] ?? value
  if (!/^(?:p\.[A-Za-z0-9_-]{6,64}|ur\d{5,15})$/.test(id)) return null
  return { id, url: `https://www.imdb.com/user/${id}/ratings/` }
}
