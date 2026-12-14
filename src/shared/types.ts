export const ROWS = {
  'for-you':'For You',
  because:'Because You Rated…',
  'hidden-gems':'Hidden Gems',
  'new-releases':'New Releases for You',
  directors:'From Your Favourite Directors',
  language:'Malayalam Movies for You',
  explore:'Outside Your Comfort Zone',
} as const
export type RowId = keyof typeof ROWS
export interface Movie {
  id:string
  tmdb:number
  name:string
  poster:string
  release:string
  genres:string[]
  keywords:string[]
  directors:string[]
  cast:string[]
  language:string
  countries:string[]
  runtime:number
  popularity:number
  votes:number
  directorIds?:number[]
  collection?:string
}
export interface Preferences {language:string;exploration:number;exposeFavorite:boolean;rows:RowId[]}
export const defaults:Preferences = {language:'ml',exploration:30,exposeFavorite:false,rows:Object.keys(ROWS) as RowId[]}
export interface PickMovie extends Movie { reason:string; affinity:number }
export type Kind = 'movie'|'series'|'episode'|'other'
export interface Rating { id:string; score:number; date:string; kind:Kind }
export interface LibraryItem {id:string;score:number|null;date:string|null;kind:Kind;source:string|null;watched:boolean;hidden:boolean;name?:string|null;pending:boolean}
export interface Status {
  csrf:string
  fixture:boolean
  tmdb:boolean
  preferences:Preferences
  lastUpdate:number|null
  nextDue:number
  progress:string
  error:string|null
  retryAt:number|null
  counts:{movies:number;scored:number;unresolved:number;series:number;episode:number;other:number}
  preview:Partial<Record<RowId,PickMovie[]>>
  mode:string
  favorite?:string
  imdb:string|null
  traktEnabled:boolean
  traktConnected:boolean
  removals:string[]
  sourceError?:string
  hasLink:boolean
  linkFingerprint:string|null
}
