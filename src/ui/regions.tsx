import { useState } from 'react'
import { ChevronLeft, ChevronRight, Globe2, Languages, Search, X } from 'lucide-react'
import {
  countryCodes,
  getRegions,
  languageCodes,
  type Preferences,
  type RegionId,
  regionLabel,
  type RowId,
} from '../shared/types'

const groups = {
  lang: { heading: 'Original language', search: 'Search languages', codes: languageCodes },
  country: { heading: 'Country of origin', search: 'Search countries', codes: countryCodes },
}
type Group = keyof typeof groups
const featured = {
  lang: ['ml', 'ta', 'hi', 'te', 'kn', 'bn', 'en', 'ko'],
  country: ['IN', 'KR', 'JP', 'US', 'FR', 'GB', 'IT', 'ES'],
}
function list(group: Group) {
  const codes = groups[group].codes
  const top = featured[group].filter((code) => codes.includes(code))
  const rest = codes.filter((code) => !top.includes(code))
  const entries = (codes: string[]) =>
    codes.map((code) => {
      const id: RegionId = `${group}-${code}`
      return { id, code, label: regionLabel(id) }
    })
  return [...entries(top), ...entries(rest).sort((a, b) => a.label.localeCompare(b.label))]
}
const choices = { lang: list('lang'), country: list('country') }

interface Props {
  draft: Preferences
  busy: boolean
  change: (draft: Preferences) => void
}

export function RegionPicker({ draft, busy, change }: Props) {
  const [group, setGroup] = useState<Group>('lang')
  const [search, setSearch] = useState('')
  const [offset, setOffset] = useState(0)
  const size = 8
  const regions = getRegions(draft)
  const rowId = (id: RegionId): RowId => (id === regions[0] ? 'language' : id)
  const onlyEnabled = (id: RegionId) => draft.rows.length === 1 && draft.rows[0] === rowId(id)
  const locked = (id: RegionId) => busy || regions.length === 1 || onlyEnabled(id)

  function toggle(id: RegionId) {
    const selected = regions.includes(id)
    if (selected ? locked(id) : busy || regions.length >= 4) return
    const next = selected ? regions.filter((v) => v !== id) : [...regions, id]
    // The first selection always owns the original "language" catalog ID.
    // Normalize to actual IDs before promotion to preserve order and disabled rows.
    const enabled = draft.rows.map((row) => (row === 'language' ? regions[0] : row))
    const visible = selected ? enabled.filter((row) => row !== id) : [...enabled, id]
    const rows: RowId[] = visible.map((row) => (row === next[0] ? 'language' : row))
    const language = next.find((v) => v.startsWith('lang-'))?.slice(5) ?? 'ml'
    change({ ...draft, regions: next, language, rows })
  }
  const query = search.toLowerCase().trim()
  const matches = choices[group].filter(
    ({ label, code }) => label.toLowerCase().includes(query) || code.toLowerCase() === query,
  )
  return (
    <section className="panel stack regional" aria-labelledby="regional-title">
      <div className="stack tight">
        <div className="between">
          <h2 id="regional-title">Regional catalogs</h2>
          <span className="region-count" aria-live="polite">
            {regions.length} of 4
          </span>
        </div>
        <p className="small">
          Choose up to four languages or countries. Each gets a separate row on your TV.
        </p>
        <div className="line wrapline region-pills">
          {regions.map((id) => {
            const Icon = id.startsWith('lang-') ? Languages : Globe2
            return (
              <button
                key={id}
                type="button"
                disabled={locked(id)}
                onClick={() => toggle(id)}
                aria-label={`Remove ${regionLabel(id)}`}
              >
                <Icon aria-hidden="true" />
                {regionLabel(id)}
                {!locked(id) && <X aria-hidden="true" />}
              </button>
            )
          })}
        </div>
      </div>
      <div className="stack tight">
        <div className="switch region-switch">
          {(Object.keys(groups) as Group[]).map((kind) => (
            <button
              key={kind}
              disabled={busy}
              type="button"
              aria-pressed={kind === group}
              onClick={() => {
                setGroup(kind)
                setSearch('')
                setOffset(0)
              }}
            >
              {groups[kind].heading}
            </button>
          ))}
        </div>
        <label className="region-search">
          <Search aria-hidden="true" />
          <input
            type="search"
            autoComplete="off"
            aria-label={groups[group].search}
            placeholder={groups[group].search}
            value={search}
            onChange={(event) => {
              setSearch(event.target.value)
              setOffset(0)
            }}
          />
        </label>
        <fieldset className="region-options" aria-label={groups[group].heading}>
          {matches.slice(offset, offset + size).map(({ id, label }) => {
            const selected = regions.includes(id)
            return (
              <label key={id} className="line">
                <input
                  type="checkbox"
                  checked={selected}
                  onChange={() => toggle(id)}
                  disabled={selected ? locked(id) : busy || regions.length >= 4}
                />
                {label}
              </label>
            )
          })}
          {!matches.length && (
            <p className="small" role="status">
              No matches. Try a different search.
            </p>
          )}
        </fieldset>
        {matches.length > size && (
          <div className="between">
            <button
              className="bare"
              type="button"
              aria-label="Previous choices"
              disabled={!offset}
              onClick={() => setOffset(offset - size)}
            >
              <ChevronLeft />
            </button>
            <span className="small" aria-live="polite">
              {offset + 1}–{Math.min(matches.length, offset + size)} of {matches.length}
            </span>
            <button
              className="bare"
              type="button"
              aria-label="Next choices"
              disabled={offset + size >= matches.length}
              onClick={() => setOffset(offset + size)}
            >
              <ChevronRight />
            </button>
          </div>
        )}
        <p className="small" aria-live="polite">
          {regions.some(onlyEnabled)
            ? 'Enable another TV row before removing your only active row.'
            : regions.length >= 4
              ? 'Remove a selection to add another catalog.'
              : regions.length === 1
                ? 'Choose another catalog first to replace this one.'
                : 'Uncheck a catalog in TV row order to hide it without removing it.'}
        </p>
      </div>
    </section>
  )
}
