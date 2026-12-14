/** Test-only D1 result accounting. Use all() for first() to retain its query metadata. */
export function meter(database: D1Database) {
  const counts = { reads: 0, writes: 0, statements: 0, calls: 0 }
  function measure<T>(result: D1Result<T>) {
    counts.reads += result.meta.rows_read
    counts.writes += result.meta.rows_written
    counts.statements++
    return result
  }
  const native = new WeakMap<D1PreparedStatement, D1PreparedStatement>()
  function wrap(statement: D1PreparedStatement): D1PreparedStatement {
    const wrapped = new Proxy(statement, {
      get(target, key) {
        if (key === 'bind') return (...values: unknown[]) => wrap(target.bind(...values))
        if (key === 'first')
          return async (column?: string) => {
            counts.calls++
            const row = measure(await target.all<Record<string, unknown>>()).results[0]
            return (column && row ? row[column] : row) ?? null
          }
        if (key === 'all' || key === 'run')
          return async () => {
            counts.calls++
            return measure(await target[key]())
          }
        return Reflect.get(target, key)
      },
    })
    native.set(wrapped, statement)
    return wrapped
  }
  const db = new Proxy(database, {
    get(target, key) {
      if (key === 'prepare') return (text: string) => wrap(target.prepare(text))
      if (key === 'batch')
        return async (statements: D1PreparedStatement[]) => {
          counts.calls++
          const values = await target.batch(statements.map((s) => native.get(s) ?? s))
          return values.map(measure)
        }
      return Reflect.get(target, key)
    },
  })
  return { db, counts }
}
