import { renderToStaticMarkup } from 'react-dom/server'
import { connection, directorReason, exploreReason, genreStretch } from '../engine/captions'
import { ROWS } from '../shared/types'

// Public examples for the Zodiac and Se7en ratings on the homepage.
const rows = [
  {
    id: 'for-you',
    films: [
      {
        tmdb: 146233,
        title: 'Prisoners',
        year: 2013,
        poster: 'uhviyknTT5cEQXbn6vWIqfM4vGm.jpg',
        reason: connection(['cast:Jake Gyllenhaal'], 'Zodiac', 146233),
      },
      {
        tmdb: 11423,
        title: 'Memories of Murder',
        year: 2003,
        poster: 'jcgUjx1QcupGzjntTVlnQ15lHqy.jpg',
        reason: connection(['keyword:serial killer'], 'Zodiac', 11423),
      },
      {
        tmdb: 395834,
        title: 'Wind River',
        year: 2017,
        poster: 'pySivdR845Hom4u4T2WNkJxe6Ad.jpg',
        reason: connection(['keyword:murder investigation'], 'Se7en', 395834),
      },
      {
        tmdb: 242582,
        title: 'Nightcrawler',
        year: 2014,
        poster: 'j9HrX8f7GbZQm1BrBiR40uFQZSb.jpg',
        reason: connection(['cast:Jake Gyllenhaal'], 'Zodiac', 242582),
      },
      {
        tmdb: 322,
        title: 'Mystic River',
        year: 2003,
        poster: 'hCHVDbo6XJGj3r2i4hVjKhE0GKF.jpg',
        reason: connection(['genre:Crime', 'genre:Drama'], 'Zodiac', 322),
      },
      {
        tmdb: 11324,
        title: 'Shutter Island',
        year: 2010,
        poster: 'nrmXQ0zcZUL8jFLrakWc90IR8z9.jpg',
        reason: connection(['cast:Mark Ruffalo'], 'Zodiac', 11324),
      },
    ],
  },
  {
    id: 'directors',
    films: [
      {
        tmdb: 2649,
        title: 'The Game',
        year: 1997,
        poster: '4UOa079915QjiTA2u5hT2yKVgUu.jpg',
        reason: directorReason('David Fincher', 2649),
      },
      {
        tmdb: 210577,
        title: 'Gone Girl',
        year: 2014,
        poster: 'ts996lKsxvjkO2yiYG0ht4qAicO.jpg',
        reason: directorReason('David Fincher', 210577),
      },
      {
        tmdb: 550,
        title: 'Fight Club',
        year: 1999,
        poster: 'jSziioSwPVrOy9Yow3XhWIBDjq1.jpg',
        reason: directorReason('David Fincher', 550),
      },
      {
        tmdb: 37799,
        title: 'The Social Network',
        year: 2010,
        poster: 'n0ybibhJtQ5icDqTp8eRytcIHJx.jpg',
        reason: directorReason('David Fincher', 37799),
      },
      {
        tmdb: 800158,
        title: 'The Killer',
        year: 2023,
        poster: 'e7Jvsry47JJQruuezjU2X1Z6J77.jpg',
        reason: directorReason('David Fincher', 800158),
      },
      {
        tmdb: 614560,
        title: 'Mank',
        year: 2020,
        poster: '4yzTcAtvzyZLLto4z04xobUK9el.jpg',
        reason: directorReason('David Fincher', 614560),
      },
    ],
  },
  {
    id: 'explore',
    films: [
      {
        tmdb: 666277,
        title: 'Past Lives',
        year: 2023,
        poster: 'k3waqVXSnvCZWfJYNtdamTgTtTA.jpg',
        reason: exploreReason(connection(['genre:Drama'], 'Zodiac', 666277), genreStretch('Romance')),
      },
      {
        tmdb: 840430,
        title: 'The Holdovers',
        year: 2023,
        poster: 'VHSzNBTwxV8vh7wylo7O9CLdac.jpg',
        reason: exploreReason(connection(['genre:Drama'], 'Zodiac', 840430), genreStretch('Comedy')),
      },
      {
        tmdb: 976893,
        title: 'Perfect Days',
        year: 2023,
        poster: 'tvUHVSTJV9ITON3oyHaWp7oaAc8.jpg',
        reason: exploreReason(
          connection(['genre:Drama'], 'Zodiac', 976893),
          'A change from the languages of your favourites.',
        ),
      },
      {
        tmdb: 191714,
        title: 'The Lunchbox',
        year: 2013,
        poster: 'jSOiz1h97i3qwjZJXY8SeLvjPsl.jpg',
        reason: exploreReason(connection(['keyword:letter'], 'Zodiac', 191714), genreStretch('Romance')),
      },
      {
        tmdb: 965150,
        title: 'Aftersun',
        year: 2022,
        poster: 'evKz85EKouVbIr51zy5fOtpNRPg.jpg',
        reason: exploreReason(connection(['genre:Drama'], 'Zodiac', 965150)),
      },
      {
        tmdb: 76,
        title: 'Before Sunrise',
        year: 1995,
        poster: 'kf1Jb1c2JAOqjuzA3H4oDM263uB.jpg',
        reason: exploreReason(connection(['genre:Drama'], 'Se7en', 76), genreStretch('Romance')),
      },
    ],
  },
] as const

export function sampleRows() {
  return renderToStaticMarkup(
    rows.map(({ id, films }) => (
      <div className="sample-row" key={id}>
        <h3 id={id}>{ROWS[id]}</h3>
        <ul aria-labelledby={id}>
          {films.map(({ tmdb, title, year, poster, reason }) => {
            const pick = `pick-${tmdb}`
            const art = (
              <img
                src={`https://image.tmdb.org/t/p/w342/${poster}`}
                alt=""
                width="160"
                height="240"
                loading="lazy"
              />
            )
            return (
              <li key={tmdb}>
                <button type="button" popoverTarget={pick} className="film">
                  {art}
                  <span>{title}</span>
                  <small>{year}</small>
                </button>
                <div
                  id={pick}
                  popover="auto"
                  className="pick"
                  role="dialog"
                  aria-labelledby={`${pick}-title`}
                  aria-describedby={`${pick}-reason`}
                >
                  <button type="button" aria-label="Close" popoverTarget={pick} popoverTargetAction="hide">
                    ×
                  </button>
                  {art}
                  <div>
                    <h4 id={`${pick}-title`}>
                      {title} <small>{year}</small>
                    </h4>
                    <p id={`${pick}-reason`}>{reason}</p>
                    <a href={`https://www.themoviedb.org/movie/${tmdb}`} rel="noreferrer">
                      View on TMDB <span aria-hidden="true">↗</span>
                    </a>
                  </div>
                </div>
              </li>
            )
          })}
        </ul>
      </div>
    )),
  )
}
