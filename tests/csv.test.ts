import { describe, expect, it } from "vitest";
import { parseRatings, compareRatings } from "../src/shared/csv";
import type { LibraryItem } from "../src/shared/types";

const header = "IMDb Rating,Title,Title Type,Date Rated,Your Rating,Const";
const csv = (...rows:string[]) => [header,...rows].join("\r\n");
const record = (score:string, date="2024-02-29", id="tt0000001", type="Movie") => `4.2,Title,${type},${date},${score},${id}`;

describe("IMDb CSV", () => {
  it("reads an iPhone export with BOM, Unicode, embedded separators, line breaks, escaped quotes and reordered fields", () => {
    const result = parseRatings(`\uFEFF${csv('2.4,"ഒരു,\r\n""film""",Movie,2025-02-28,10,tt0000001', "")}`);
    expect(result.ratings).toEqual([{id:"tt0000001",score:10,date:"2025-02-28",kind:"movie"}]);
    expect(result.names.get("tt0000001")).toBe('ഒരു,\r\n"film"');
  });
  it("keeps every personal score regardless of IMDb average", () => {
    const scores = [...Array(56).fill(10), 9,7,2,1,1,1];
    const {ratings} = parseRatings(csv(...scores.map((n,i)=>record(String(n),"2025-02-20",`tt${String(i+1).padStart(7,"0")}`))));
    expect(ratings.map(r=>r.score)).toEqual(scores);
    expect(ratings.every(r=>r.date === "2025-02-20")).toBe(true);
    expect(scores.reduce((a,b)=>a+b,0)/scores.length).toBeCloseTo(9.37,2);
  });
  it("distinguishes series, episodes and other unsupported records", () => {
    const result = parseRatings(csv(...["Movie","TV Mini Series","TV Series","TV Episode","Video Game"].map((type,i)=>record("1","2024-01-01",`tt000000${i+1}`,type))));
    expect(result.counts).toEqual({movie:1,series:2,episode:1,other:1});
  });
  it("reports invalid rows without silently accepting invalid scores, dates or titles", () => {
    const result = parseRatings(csv(...["","0","11","1.0","1e1","3.5","-2"].map(s=>record(s)),record("2","2025-02-31"),record("4","2025-01-01","bad"),"incomplete",record("8")));
    expect(result.invalid).toBe(10);
    expect(result.ratings).toHaveLength(1);
    expect(result.issues[0]).toContain("Record 1");
  });
  it("rejects malformed, ambiguous or oversized files entirely", () => {
    expect(()=>parseRatings(csv('7.4,"unclosed,Movie,2025-01-01,1,tt0000001'))).toThrow(/formatting/);
    expect(()=>parseRatings("Title,IMDb Rating,Const\nTest,2,tt0000001")).toThrow(/Your Rating/);
    expect(()=>parseRatings(`${header},Const\n${record("2")},tt0000002`)).toThrow(/More than one/);
    expect(()=>parseRatings(header)).toThrow(/No ratings/);
    expect(()=>parseRatings(csv(...Array(4001).fill(record("5"))))).toThrow(/4,000/);
  });
  it("keeps latest unambiguous records, regardless of input order", () => {
    const duplicate = [record("1"),record("9"),record("9")];
    expect(parseRatings(csv(...duplicate))).toMatchObject({conflict:1,duplicate:2,ratings:[]});
    const rows = [...duplicate, record("10","2025-01-01")];
    for(const order of [rows,rows.toReversed()]) {
      const result = parseRatings(csv(...order));
      expect(result.ratings.map(r=>r.score)).toEqual([10]);
      expect(result.conflict).toBe(0);
    }
  });
  it("flags repeat imports, conflicts and manual overrides before submission", () => {
    const {ratings} = parseRatings(csv(...[1,2,3,4,5].map(id => record("8","2024-01-01",`tt000000${id}`))));
    const records:LibraryItem[] = ratings.slice(0,4).map(r=>({...r,source:"csv",hidden:false,watched:false,pending:false}));
    records[0].source = "manual";
    records[1].date = "2023-12-31";
    records[2].score = 6;
    expect(compareRatings(ratings, records)).toEqual({manual:1,changed:1,conflict:1,duplicate:1,added:1});
  });
});
