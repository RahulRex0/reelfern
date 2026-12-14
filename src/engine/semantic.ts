import type { Movie } from '../shared/types'
import { meaningful } from './scoring'

// The text contains public film metadata only. The rating, watch times and
// membership in any particular profile never enter the embedding request.
export function movieText(m:Movie){
  return `title: ${m.name} | text: ${m.overview ?? ''} Genres: ${m.genres.join(', ')}. Themes: ${m.keywords.filter(meaningful).join(', ')}.`.slice(0,1300)
}
export async function movieSignature(m:Movie) {
  const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(movieText(m)))
  return btoa(String.fromCharCode(...new Uint8Array(hash)))
}
export function unit(x:number[]){
  const length=Math.hypot(...x)
  return length>0 && Number.isFinite(length)? x.map(v=>v/length):[]
}
// D1 returns blobs as arrays of numbers. Base64 keeps the JSON transport
// compact and a second normalization on read corrects quantization drift.
export function pack(x:number[]){
  const v=unit(x)
  if(!v.length || v.length>1024) throw new Error('Invalid movie embedding')
  return btoa(String.fromCharCode(...v.map(n=>Math.round(n*127)+128)))
}
export function unpack(value:string){
  try{return unit(Array.from(atob(value), c=>c.charCodeAt(0)-128))}catch{return []}
}
export type Taste = { sum:number[], mass:number, count:number, total:number }
export const emptyTaste=():Taste=>({sum:[],mass:0,count:0,total:0})
export function includeRating(t:Taste,x:number[],rating:number,base:number){
  t.total++
  if(!x.length || (t.sum.length && x.length!==t.sum.length))return
  if(!t.sum.length)t.sum=Array(x.length).fill(0)
  const weight=rating-base
  t.mass+=Math.abs(weight)
  t.count++
  for(let i=0;i<x.length;i++)t.sum[i]+=x[i]*weight
}
export function similarity(a:number[],b:number[]){
  if(a.length!==b.length)return 0
  let value=0
  for(let i=0;i<a.length;i++)value+=a[i]*b[i]
  return value
}
export const DEFAULT_SEMANTIC_WEIGHT=0.4
export function semanticAffinity(t:Taste,x:number[]){
  if(!t.mass || !x.length || t.sum.length!==x.length || t.count!==t.total)return undefined
  return similarity(t.sum,x)/t.mass
}
// Center the semantic channel against this exact candidate set. This removes
// the offset that even unrelated plots can share. Match the metadata spread
// before mixing, with shrinkage for very small or flat samples.
export function calibrate(items:{affinity:number, semantic?:number}[],weight=DEFAULT_SEMANTIC_WEIGHT){
  const values=items.filter(i=>i.semantic!==undefined)
  if(values.length<2 || !Number.isFinite(weight) || weight<=0)return false
  const stats=(x:number[])=>{
    const mean=x.reduce((a,b)=>a+b,0)/x.length
    return {mean,sd:Math.sqrt(x.reduce((a,b)=>a+(b-mean)**2,0)/x.length)}
  }
  const meta=stats(values.map(i=>i.affinity)),semantic=stats(values.map(i=>i.semantic??0))
  if(semantic.sd<1e-7)return false
  for(const item of values){
    const z=Math.max(-3,Math.min(3,((item.semantic??0)-semantic.mean)/Math.max(.005,semantic.sd)))
    const calibrated=meta.mean+z*Math.max(.025,meta.sd)
    const w=Math.min(1,weight)
    const combined=(1-w)*item.affinity+w*calibrated
    item.affinity=item.affinity<0?Math.min(0,combined):combined
  }
  return true
}
