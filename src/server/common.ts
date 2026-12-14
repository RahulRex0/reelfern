import type {Preferences} from '../shared/types'
import {ROWS} from '../shared/types'
declare global {
 interface Env { TMDB_READ_TOKEN?:string; FIXTURES?:string }
}
export const mutationBudget = 66_000
export const day=86400000
export const tt=/^tt\d{7,10}$/
export const local=(url:URL)=>['localhost','127.0.0.1','[::1]'].includes(url.hostname)
export const fixture=(env:Env)=>env.FIXTURES==='local'
export type Profile = {id:string;token:string|null;preferences:string;active:string|null;revision:number; mode:string;favorite:string|null;next_due:number;last_update:number|null;error:string|null;retry_at:number|null;fixture:number;feature_version:number}
export type Job = {id:string;profile:string;revision:number;phase:string;cursor:string;candidates:string;owner:string;steps:number;attempt:number;lease:number}
export function sql(env:Env,statement:string,...params:unknown[]) {
 return env.DB.prepare(statement).bind(...params)
}
export function random(){
 return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'')
}
export async function digest(value:string){
 const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))
 return Array.from(new Uint8Array(hash),x=>x.toString(16).padStart(2,'0')).join('')
}
export class ApiError extends Error {constructor(message:string,public status=400){super(message)}}
export function check(ok:unknown,msg='Invalid input.',status=400):asserts ok {
 if(!ok) throw new ApiError(msg,status)
}
export function preferences(v:Record<string,unknown>):Preferences{
 const {rows,language,exploration,exposeFavorite}=v
 check(Array.isArray(rows)&&rows.length>0&&rows.length<=7&&new Set(rows).size===rows.length&&rows.every(x=>typeof x==='string'&&Object.hasOwn(ROWS,x)))
 check(typeof language==='string'&&/^[a-z]{2}$/.test(language))
 check(typeof exploration==='number'&&Number.isInteger(exploration)&&exploration>=0&&exploration<=100&&typeof exposeFavorite==='boolean')
 return {rows,language,exploration,exposeFavorite}
}
export async function spend(env:Env,key:string,limit:number,period:number,cost=1){
 const bucket=Math.floor(Date.now()/period)
 const res=await sql(env,`INSERT INTO counters VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET amount=amount+excluded.amount
 WHERE amount+excluded.amount<=? RETURNING amount`,key+':'+bucket,cost,(bucket+1)*period,limit).first()
 return !!res
}
export const visible=`(score IS NOT NULL OR watched=1 OR hidden=1)`
export const excluded=(id:string)=>`NOT EXISTS(SELECT 1 FROM library l WHERE l.profile=? AND l.id=${id} AND ${visible})`
