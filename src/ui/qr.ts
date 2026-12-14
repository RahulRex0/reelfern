// ISO/IEC 18004 QR Code (Byte mode, EC Level L, Versions 1–8) rendered as crisp SVG.
const VERSIONS = [
  { size: 21, total: 26, blocks: 1, dataPerBlock: 19, eccPerBlock: 7, align: [] as number[] },
  { size: 25, total: 44, blocks: 1, dataPerBlock: 34, eccPerBlock: 10, align: [6, 18] },
  { size: 29, total: 70, blocks: 1, dataPerBlock: 55, eccPerBlock: 15, align: [6, 22] },
  { size: 33, total: 100, blocks: 1, dataPerBlock: 80, eccPerBlock: 20, align: [6, 26] },
  { size: 37, total: 134, blocks: 1, dataPerBlock: 108, eccPerBlock: 26, align: [6, 30] },
  { size: 41, total: 172, blocks: 2, dataPerBlock: 68, eccPerBlock: 18, align: [6, 34] },
  { size: 45, total: 196, blocks: 2, dataPerBlock: 78, eccPerBlock: 20, align: [6, 22, 38] },
  { size: 49, total: 242, blocks: 2, dataPerBlock: 97, eccPerBlock: 24, align: [6, 24, 42] },
] as const

const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
for (let i = 0, x = 1; i < 255; i++) {
  GF_EXP[i] = x
  GF_EXP[i + 255] = x
  GF_LOG[x] = i
  x = (x << 1) ^ (x & 0x80 ? 0x11d : 0)
}
const gfMul = (a: number, b: number) => (a && b ? GF_EXP[GF_LOG[a] + GF_LOG[b]] : 0)

function rsPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1])
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1)
    const root = GF_EXP[i]
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], root)
    }
    poly = next
  }
  return poly
}

function rsRemainder(data: Uint8Array, degree: number): Uint8Array {
  const gen = rsPoly(degree)
  const buf = new Uint8Array(data.length + degree)
  buf.set(data)
  for (let i = 0; i < data.length; i++) {
    const coef = buf[i]
    if (!coef) continue
    for (let j = 0; j < gen.length; j++) buf[i + j] ^= gfMul(gen[j], coef)
  }
  return buf.slice(data.length)
}

function bch(value: number, poly: number, bits: number): number {
  let rem = value << bits
  const top = 1 << bits
  for (let i = 5; i >= 0; i--) {
    if (rem & (top << i)) rem ^= poly << i
  }
  return (value << bits) | rem
}

const MASKS = [
  (r: number, c: number) => (r + c) % 2 === 0,
  (r: number) => r % 2 === 0,
  (_r: number, c: number) => c % 3 === 0,
  (r: number, c: number) => (r + c) % 3 === 0,
  (r: number, c: number) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r: number, c: number) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r: number, c: number) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r: number, c: number) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
]

function penalty(grid: boolean[][]): number {
  const n = grid.length
  let score = 0
  for (let r = 0; r < n; r++) {
    let runH = 1
    let runV = 1
    for (let c = 1; c < n; c++) {
      runH = grid[r][c] === grid[r][c - 1] ? runH + 1 : 1
      if (runH === 5) score += 3
      else if (runH > 5) score++
      runV = grid[c][r] === grid[c - 1][r] ? runV + 1 : 1
      if (runV === 5) score += 3
      else if (runV > 5) score++
    }
  }
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const dark = grid[r][c]
      if (grid[r][c + 1] === dark && grid[r + 1][c] === dark && grid[r + 1][c + 1] === dark) score += 3
    }
  }
  const match = (line: boolean[]) => {
    let hits = 0
    for (let i = 0; i <= line.length - 11; i++) {
      const a =
        line[i] &&
        !line[i + 1] &&
        line[i + 2] &&
        line[i + 3] &&
        line[i + 4] &&
        !line[i + 5] &&
        line[i + 6] &&
        !line[i + 7] &&
        !line[i + 8] &&
        !line[i + 9] &&
        !line[i + 10]
      const b =
        !line[i] &&
        !line[i + 1] &&
        !line[i + 2] &&
        !line[i + 3] &&
        line[i + 4] &&
        !line[i + 5] &&
        line[i + 6] &&
        line[i + 7] &&
        line[i + 8] &&
        !line[i + 9] &&
        line[i + 10]
      if (a || b) hits++
    }
    return hits * 40
  }
  let darkCount = 0
  for (let r = 0; r < n; r++) {
    score += match(grid[r])
    const col: boolean[] = []
    for (let c = 0; c < n; c++) {
      if (grid[r][c]) darkCount++
      col.push(grid[c][r])
    }
    score += match(col)
  }
  const pct = (darkCount * 100) / (n * n)
  score += Math.floor(Math.abs(pct - 50) / 5) * 10
  return score
}

export function qrMatrix(text: string): boolean[][] | null {
  const bytes = new TextEncoder().encode(text)
  const index = VERSIONS.findIndex((v) => bytes.length <= v.blocks * v.dataPerBlock - 2)
  if (index < 0) return null
  const spec = VERSIONS[index]
  const version = index + 1
  const dataCap = spec.blocks * spec.dataPerBlock

  const bits: number[] = []
  const push = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1)
  }
  push(0b0100, 4) // Byte mode
  push(bytes.length, 8) // Byte count (versions 1-9 use 8 bits)
  for (const b of bytes) push(b, 8)
  push(0, Math.min(4, dataCap * 8 - bits.length))
  while (bits.length % 8) bits.push(0)
  for (let pad = 0; bits.length < dataCap * 8; pad++) push(pad % 2 === 0 ? 0xec : 0x11, 8)

  const data = new Uint8Array(dataCap)
  for (let i = 0; i < dataCap; i++) {
    let byte = 0
    for (let b = 0; b < 8; b++) byte = (byte << 1) | bits[i * 8 + b]
    data[i] = byte
  }
  const blockData: Uint8Array[] = []
  const blockEcc: Uint8Array[] = []
  for (let i = 0; i < spec.blocks; i++) {
    const slice = data.slice(i * spec.dataPerBlock, (i + 1) * spec.dataPerBlock)
    blockData.push(slice)
    blockEcc.push(rsRemainder(slice, spec.eccPerBlock))
  }
  const codewords: number[] = []
  for (let i = 0; i < spec.dataPerBlock; i++) for (const b of blockData) codewords.push(b[i])
  for (let i = 0; i < spec.eccPerBlock; i++) for (const e of blockEcc) codewords.push(e[i])

  const n = spec.size
  const base: boolean[][] = Array.from({ length: n }, () => Array<boolean>(n).fill(false))
  const fixed: boolean[][] = Array.from({ length: n }, () => Array<boolean>(n).fill(false))
  const mark = (r: number, c: number, dark: boolean) => {
    if (r >= 0 && r < n && c >= 0 && c < n) {
      base[r][c] = dark
      fixed[r][c] = true
    }
  }
  const finder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const inside = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
        const border = dr === 0 || dr === 6 || dc === 0 || dc === 6
        const center = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4
        mark(top + dr, left + dc, inside && (border || center))
      }
    }
  }
  finder(0, 0)
  finder(0, n - 7)
  finder(n - 7, 0)

  for (let i = 8; i < n - 8; i++) {
    mark(6, i, i % 2 === 0)
    mark(i, 6, i % 2 === 0)
  }
  for (const r of spec.align) {
    for (const c of spec.align) {
      if (fixed[r][c]) continue
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          mark(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1)
        }
      }
    }
  }
  // Reserve format info + dark module
  for (let i = 0; i < 9; i++) {
    if (i !== 6) {
      mark(8, i, false)
      mark(i, 8, false)
    }
  }
  for (let i = 0; i < 8; i++) {
    mark(8, n - 1 - i, false)
    mark(n - 1 - i, 8, false)
  }
  mark(n - 8, 8, true)

  if (version >= 7) {
    const vInfo = bch(version, 0x1f25, 12)
    for (let i = 0; i < 18; i++) {
      const dark = Boolean((vInfo >> i) & 1)
      const a = Math.floor(i / 3)
      const b = n - 11 + (i % 3)
      mark(a, b, dark)
      mark(b, a, dark)
    }
  }

  // Place data bits in standard zig-zag order
  let bitIdx = 0
  const totalBits = codewords.length * 8
  for (let col = n - 1; col >= 1; col -= 2) {
    if (col === 6) col--
    const upward = ((n - 1 - col) >> 1) % 2 === 0
    for (let step = 0; step < n; step++) {
      const r = upward ? n - 1 - step : step
      for (const c of [col, col - 1]) {
        if (fixed[r][c]) continue
        const dark = bitIdx < totalBits ? Boolean((codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1) : false
        base[r][c] = dark
        bitIdx++
      }
    }
  }

  let bestGrid = base
  let bestScore = Infinity
  for (let m = 0; m < MASKS.length; m++) {
    const maskFn = MASKS[m]
    const grid = base.map((row, r) => row.map((v, c) => (fixed[r][c] ? v : v !== maskFn(r, c))))
    const fmt = bch((0b01 << 3) | m, 0x537, 10) ^ 0x5412
    for (let i = 0; i < 6; i++) {
      const dark = Boolean((fmt >> i) & 1)
      grid[8][i] = dark
      grid[n - 1 - i][8] = dark
    }
    grid[8][7] = Boolean((fmt >> 6) & 1)
    grid[n - 7][8] = Boolean((fmt >> 6) & 1)
    grid[8][8] = Boolean((fmt >> 7) & 1)
    grid[7][8] = Boolean((fmt >> 8) & 1)
    for (let i = 0; i < 6; i++) {
      const dark = Boolean((fmt >> (14 - i)) & 1)
      grid[i][8] = dark
      grid[8][n - 1 - i] = dark
    }
    grid[8][n - 7] = Boolean((fmt >> 8) & 1)
    grid[8][n - 8] = Boolean((fmt >> 7) & 1)

    const s = penalty(grid)
    if (s < bestScore) {
      bestScore = s
      bestGrid = grid
    }
  }
  return bestGrid
}
