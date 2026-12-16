import { useState } from 'react'
import { ArrowDown, ArrowRight, ArrowUp, Check, EyeOff, Star } from 'lucide-react'
import { rowLabel, rowOptions, type Preferences, type RowId } from '../shared/types'
import { RegionPicker } from './regions'
import { useProfile } from './shared'

export function Rows() {
  const { status, busy, go, post, run } = useProfile()
  const { preferences, preview, mode, favorite } = status
  // Polls and tab visibility changes return a fresh preferences object even
  // when nothing changed. Only a successful save should clear local edits.
  const [edits, setDraft] = useState<Preferences>()
  const draft = edits ?? preferences
  const [selected, setSelected] = useState<RowId>()
  const [ratingId, setRatingId] = useState<string | null>(null)
  const order = [...draft.rows, ...rowOptions(draft).filter((id) => !draft.rows.includes(id))]
  const shown = selected && preferences.rows.includes(selected) ? selected : preferences.rows[0]
  const films = preview[shown] ?? []
  function move(index: number, direction: number) {
    const rows = [...draft.rows]
    const [item] = rows.splice(index, 1)
    rows.splice(index + direction, 0, item)
    setDraft({ ...draft, rows })
  }
  return (
    <div className="stack">
      <section className="panel stack">
        <div className="between wrapline">
          <div>
            <h2>Catalog preview</h2>
            <span className="small">{films.length} {films.length===1?'film':'films'}{status.semantic ? ' · Semantic matching on' : ''}</span>
          </div>
          <select
            value={shown}
            aria-label="Preview row"
            onChange={(event) => {
              setSelected(event.target.value as RowId)
              setRatingId(null)
            }}
          >
            {preferences.rows.map((id) => (
              <option key={id} value={id}>
                {rowLabel(id, preferences)}
              </option>
            ))}
          </select>
        </div>
        {mode === 'discovery' && <p>Discovery · Rate a few movies to start personalizing your picks.</p>}
        {mode === 'exploration' && (
          <p>
            Exploratory picks · We’re trying different films while avoiding similarities to your lower
            ratings.
          </p>
        )}
        {shown === 'because' && favorite && films.length > 0 && (
          <p>
            Each pick connects to <strong>{favorite}</strong>.{' '}
            {preferences.exposeFavorite ? 'This title is shown on your TV.' : 'This title is hidden on your TV.'}
          </p>
        )}
        {shown === 'explore' && preferences.rows.includes('for-you') && (
          <p className="small">
            A different direction with a link to your taste. Films in For You stay out of this row.
          </p>
        )}
        {films.length ? (
          <div className="picks">
            {films.map((film) => (
              <article key={film.id}>
                <img
                  loading="lazy"
                  src={film.poster}
                  alt=""
                  width={220}
                  height={330}
                  referrerPolicy="no-referrer"
                />
                <h3>
                  {film.name} <small>{film.release?.slice(0, 4)}</small>
                </h3>
                <p className="small">{film.reason}</p>
                <div className="pick-actions">
                  <div className="pick-buttons">
                    <button
                      type="button"
                      className="pick-action pick-watched"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await post('edit', { id: film.id, watched: true })
                          setRatingId((current) => (current === film.id ? null : current))
                        }, 'Marked watched. Manage it in your library.')
                      }
                    >
                      <Check /> Already watched
                    </button>
                    <button
                      type="button"
                      className="pick-action pick-rate"
                      aria-expanded={ratingId === film.id}
                      disabled={busy}
                      onClick={() => setRatingId((current) => (current === film.id ? null : film.id))}
                    >
                      <Star /> Rate
                    </button>
                    <button
                      type="button"
                      className="pick-action pick-hide"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await post('edit', { id: film.id, hidden: true })
                          setRatingId((current) => (current === film.id ? null : current))
                        }, 'Movie hidden. Restore it in your library.')
                      }
                    >
                      <EyeOff /> Hide movie
                    </button>
                  </div>
                  {ratingId === film.id && (
                    <fieldset className="pick-scores" aria-label={`Rate ${film.name}`}>
                      {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => (
                        <button
                          key={n}
                          type="button"
                          disabled={busy}
                          aria-label={`Rate ${film.name} ${n} out of 10`}
                          onClick={() =>
                            void run(async () => {
                              await post('edit', { id: film.id, score: n, origin: 'rows' })
                              setRatingId(null)
                            }, `Rated ${film.name} ${n}/10.`)
                          }
                        >
                          {n}
                        </button>
                      ))}
                    </fieldset>
                  )}
                </div>
              </article>
            ))}
          </div>
        ) : (
          <p className="empty">
            {status.progress
              ? 'Preparing your recommendations…'
              : 'No matches for this row yet. Try another row or add ratings.'}
          </p>
        )}
      </section>
      <div className="halves">
        <RegionPicker draft={draft} busy={busy} change={setDraft} />
        <section className="panel stack">
          <h2>TV row order</h2>
          <p className="small">Choose at least one row. The arrows move enabled rows up or down.</p>
          <ol className="order">
            {order.map((id, index) => {
              const enabled = draft.rows.includes(id)
              const name = rowLabel(id, draft)
              return (
                <li key={id} className="between">
                  <label className="line">
                    <input
                      type="checkbox"
                      checked={enabled}
                      disabled={busy || (enabled && draft.rows.length === 1)}
                      onChange={() =>
                        setDraft({
                          ...draft,
                          rows: enabled ? draft.rows.filter((r) => r !== id) : [...draft.rows, id],
                        })
                      }
                    />
                    {name}
                  </label>
                  {enabled && (
                    <div className="line">
                      <button
                        className="bare"
                        type="button"
                        aria-label={`Move ${name} up`}
                        disabled={busy || index === 0}
                        onClick={() => move(index, -1)}
                      >
                        <ArrowUp />
                      </button>
                      <button
                        className="bare"
                        type="button"
                        aria-label={`Move ${name} down`}
                        disabled={busy || index === draft.rows.length - 1}
                        onClick={() => move(index, 1)}
                      >
                        <ArrowDown />
                      </button>
                    </div>
                  )}
                </li>
              )
            })}
          </ol>
        </section>
      </div>
      <section className="panel stack">
        <h2>Personalize</h2>
        <div className="halves">
          <label className="stack tight">
            Exploration · {draft.exploration}%
            <input
              type="range"
              min="0"
              max="100"
              disabled={busy}
              value={draft.exploration}
              onChange={(e) => setDraft({ ...draft, exploration: e.target.valueAsNumber })}
            />
            <span className="between small">
              <span>Closer matches</span>
              <span>More variety</span>
            </span>
            <span className="small">Adjusts variety within each row. Outside Your Comfort Zone always has separate picks.</span>
          </label>
          <div className="stack tight">
            <label className="line">
              <input
                type="checkbox"
                disabled={busy}
                checked={draft.exposeFavorite}
                onChange={(e) => setDraft({ ...draft, exposeFavorite: e.target.checked })}
              />
              Show my recent watch in the “Because You Watched…” TV label
            </label>
            <p className="small">
              Anyone with your TV link can see that label. Explanations stay in this dashboard.
            </p>
          </div>
        </div>
        <div className="line wrapline">
          <button
            className="primary"
            type="button"
            disabled={busy}
            onClick={() =>
              void run(
                async () => {
                  await post('preferences', draft)
                  setDraft(undefined)
                },
                'Preferences saved. Refresh the add-on in your TV app if labels are cached.',
              )
            }
          >
            <Check /> Save preferences
          </button>
          <button type="button" disabled={busy} onClick={() => go('Install')}>
            Connect your TV <ArrowRight />
          </button>
        </div>
      </section>
    </div>
  )
}
