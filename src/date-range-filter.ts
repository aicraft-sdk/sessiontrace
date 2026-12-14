const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

const END_OF_DAY_HOURS = 23
const END_OF_DAY_MINUTES = 59
const END_OF_DAY_SECONDS = 59
const END_OF_DAY_MS = 999

export type BillingPeriodRange = {
  start: Date
  end: Date
  label: string
}

/// Returns the last calendar day of the month containing `year`/`monthIndex`.
/// monthIndex is 0-based (0 = January).
function lastDayOfMonth(year: number, monthIndex: number): number {
  // new Date(year, monthIndex + 1, 0) returns the last day of monthIndex.
  return new Date(year, monthIndex + 1, 0).getDate()
}

/// Computes the user's current billing period given a calendar `today` and a
/// `resetDay` (1-31). Inclusive end semantics: if today=Apr 15, resetDay=5,
/// the cycle is Apr 5 (00:00:00) → May 4 (23:59:59).
///
/// Edge cases:
/// - resetDay=31 on a 30-day month: end is capped at the last day of that month
/// - resetDay=29 on non-leap February: end is capped at Feb 28
/// - resetDay matches today: today is the start of the cycle (not the previous one)
export function getBillingPeriodRange(today: Date, resetDay: number): BillingPeriodRange {
  if (!Number.isInteger(resetDay) || resetDay < 1 || resetDay > 31) {
    throw new Error(`resetDay must be an integer from 1 to 31; got ${resetDay}`)
  }
  const year = today.getFullYear()
  const month = today.getMonth()
  const date = today.getDate()

  // Determine the calendar month that owns this cycle's start.
  // If today's date >= resetDay, the cycle started in this month.
  // Otherwise, the cycle started in the previous month.
  const startInThisMonth = date >= resetDay
  const startYear = startInThisMonth ? year : (month === 0 ? year - 1 : year)
  const startMonth = startInThisMonth ? month : (month === 0 ? 11 : month - 1)

  // Cap the start day to the last day of the start month (e.g. resetDay=31 in Feb).
  const startDay = Math.min(resetDay, lastDayOfMonth(startYear, startMonth))

  // The end of the cycle is the day before the next reset, in the next month.
  const endYear = startMonth === 11 ? startYear + 1 : startYear
  const endMonth = startMonth === 11 ? 0 : startMonth + 1
  // Inclusive end: the day before the next reset day, capped to the end month's length.
  const endMonthLastDay = lastDayOfMonth(endYear, endMonth)
  const nextResetDay = Math.min(resetDay, endMonthLastDay)
  // If next reset day is the 1st (impossible since resetDay is 1-31 with Math.min capping),
  // the end becomes the last day of the previous month. For all reasonable resetDays,
  // end is one day before nextResetDay in the same month.
  let endDay: number
  let finalEndMonth: number
  let finalEndYear: number
  if (nextResetDay === 1) {
    // Wrap: end is the last day of the start month
    endDay = lastDayOfMonth(startYear, startMonth)
    finalEndMonth = startMonth
    finalEndYear = startYear
  } else {
    endDay = nextResetDay - 1
    finalEndMonth = endMonth
    finalEndYear = endYear
  }

  // If resetDay > endMonthLastDay (e.g. resetDay=31, endMonth has 30 days),
  // the cycle should end on the last day of endMonth (the cap).
  if (resetDay > endMonthLastDay) {
    endDay = endMonthLastDay
    finalEndMonth = endMonth
    finalEndYear = endYear
  }

  const start = new Date(startYear, startMonth, startDay, 0, 0, 0, 0)
  const end = new Date(
    finalEndYear,
    finalEndMonth,
    endDay,
    END_OF_DAY_HOURS,
    END_OF_DAY_MINUTES,
    END_OF_DAY_SECONDS,
    END_OF_DAY_MS,
  )

  const label = `Billing period (${MONTH_NAMES[startMonth]} ${startDay} → ${MONTH_NAMES[finalEndMonth]} ${endDay})`

  return { start, end, label }
}
