// drizzle wraps D1 errors in DrizzleQueryError, so follow cause as well

export const isUniqueViolation = (e: unknown): boolean => {
  if (!(e instanceof Error)) return false
  return /UNIQUE/i.test(e.message) || isUniqueViolation(e.cause)
}

// A unique violation on one column, named as SQLite reports it (table.column)
export const isUniqueViolationOn = (e: unknown, column: string): boolean => {
  if (!(e instanceof Error)) return false
  return (
    (/UNIQUE/i.test(e.message) && e.message.includes(column)) ||
    isUniqueViolationOn(e.cause, column)
  )
}

export const isNotNullViolation = (e: unknown): boolean => {
  if (!(e instanceof Error)) return false
  return /NOT NULL/i.test(e.message) || isNotNullViolation(e.cause)
}
