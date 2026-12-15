import { renderToStaticMarkup } from 'react-dom/server'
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
        reason:
          'As in Zodiac, the search for answers becomes an obsession. A detective pursues one lead while a missing girl’s father takes matters into his own hands.',
      },
      {
        tmdb: 11423,
        title: 'Memories of Murder',
        year: 2003,
        poster: 'jcgUjx1QcupGzjntTVlnQ15lHqy.jpg',
        reason:
          'If you kept picking apart the clues in Zodiac, try this Korean mystery. Two detectives have very different ideas about how to catch a killer.',
      },
      {
        tmdb: 395834,
        title: 'Wind River',
        year: 2017,
        poster: 'pySivdR845Hom4u4T2WNkJxe6Ad.jpg',
        reason:
          'A tracker and an FBI agent have to read the clues in the snow before the next storm buries them. It’s a slow, tense search like the one in Se7en.',
      },
      {
        tmdb: 242582,
        title: 'Nightcrawler',
        year: 2014,
        poster: 'j9HrX8f7GbZQm1BrBiR40uFQZSb.jpg',
        reason:
          'If the newsroom scenes in Zodiac hooked you, follow a Los Angeles cameraman who starts to shape the crimes he covers.',
      },
      {
        tmdb: 322,
        title: 'Mystic River',
        year: 2003,
        poster: 'hCHVDbo6XJGj3r2i4hVjKhE0GKF.jpg',
        reason:
          'Three childhood friends find themselves on different sides of a murder investigation. As in Zodiac, the case reaches deep into their private lives.',
      },
      {
        tmdb: 11324,
        title: 'Shutter Island',
        year: 2010,
        poster: 'nrmXQ0zcZUL8jFLrakWc90IR8z9.jpg',
        reason:
          'If you liked second-guessing every lead in Se7en, try following a marshal as he searches an island hospital for a missing patient.',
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
        reason:
          'David Fincher directed both your 9/10 picks. In The Game, a birthday gift leaves a banker wondering which parts of his life are staged.',
      },
      {
        tmdb: 210577,
        title: 'Gone Girl',
        year: 2014,
        poster: 'ts996lKsxvjkO2yiYG0ht4qAicO.jpg',
        reason:
          'Fincher returns to the media frenzy of Zodiac. This time a missing woman’s husband has to convince an audience he’s innocent.',
      },
      {
        tmdb: 550,
        title: 'Fight Club',
        year: 1999,
        poster: 'jSziioSwPVrOy9Yow3XhWIBDjq1.jpg',
        reason:
          'You gave Fincher’s Se7en a 9/10. Here he puts you inside the head of a sleepless office worker with a dangerous new friend.',
      },
      {
        tmdb: 37799,
        title: 'The Social Network',
        year: 2010,
        poster: 'n0ybibhJtQ5icDqTp8eRytcIHJx.jpg',
        reason:
          'Fincher brings the pace of a police interview to a fight over who deserves credit for creating Facebook. Watch how the same story changes between depositions.',
      },
      {
        tmdb: 800158,
        title: 'The Killer',
        year: 2023,
        poster: 'e7Jvsry47JJQruuezjU2X1Z6J77.jpg',
        reason:
          'In Se7en, Fincher had you follow the detectives. Here you follow a meticulous assassin on the day his plan goes wrong.',
      },
      {
        tmdb: 614560,
        title: 'Mank',
        year: 2020,
        poster: '4yzTcAtvzyZLLto4z04xobUK9el.jpg',
        reason:
          'Fincher pieces together the Hollywood memories that Herman Mankiewicz drew on while writing Citizen Kane.',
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
        reason:
          'Try a quieter kind of suspense. Two childhood friends meet again in New York, and every pause leaves room for what might have been.',
      },
      {
        tmdb: 840430,
        title: 'The Holdovers',
        year: 2023,
        poster: 'VHSzNBTwxV8vh7wylo7O9CLdac.jpg',
        reason:
          'Take a break from crime stories. A teacher, a student and a cook spend Christmas at an empty boarding school, slowly figuring each other out.',
      },
      {
        tmdb: 976893,
        title: 'Perfect Days',
        year: 2023,
        poster: 'tvUHVSTJV9ITON3oyHaWp7oaAc8.jpg',
        reason:
          'The small details mattered in Zodiac. Here they’re the point, as tiny changes in a Tokyo cleaner’s daily routine reveal his life.',
      },
      {
        tmdb: 191714,
        title: 'The Lunchbox',
        year: 2013,
        poster: 'jSOiz1h97i3qwjZJXY8SeLvjPsl.jpg',
        reason:
          'A lunch delivered to the wrong desk starts a correspondence between two strangers in Mumbai. The suspense is in waiting for the next note.',
      },
      {
        tmdb: 965150,
        title: 'Aftersun',
        year: 2022,
        poster: 'evKz85EKouVbIr51zy5fOtpNRPg.jpg',
        reason:
          'You liked piecing together clues in Zodiac. Here a daughter studies old holiday footage for signs of what her father was going through.',
      },
      {
        tmdb: 76,
        title: 'Before Sunrise',
        year: 1995,
        poster: 'kf1Jb1c2JAOqjuzA3H4oDM263uB.jpg',
        reason:
          'A ticking clock gives this romance its tension. Two strangers have one night in Vienna before a morning flight takes them apart.',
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
