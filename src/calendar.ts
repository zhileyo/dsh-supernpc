/**
 * 日历换算：西历 → 农历 / 干支 / 生肖 / 二十四节气。
 *
 * 三档来源在界面上必须分得清：星期与年月日可直接写；农历与干支走运行时 ICU；
 * 节气用通用公式近似（±1 天），`approx` 必须一并展示，不编造。
 */

const WEEKDAY_LABELS = ['日', '一', '二', '三', '四', '五', '六']
const ZODIAC = ['鼠', '牛', '虎', '兔', '龙', '蛇', '马', '羊', '猴', '鸡', '狗', '猪']
const SOLAR_TERM_NAMES = [
  '小寒', '大寒', '立春', '雨水', '惊蛰', '春分', '清明', '谷雨', '立夏', '小满', '芒种', '夏至',
  '小暑', '大暑', '立秋', '处暑', '白露', '秋分', '寒露', '霜降', '立冬', '小雪', '大雪', '冬至',
]
const SOLAR_TERM_C = [
  5.4055, 20.12, 3.87, 18.73, 5.63, 20.646, 4.81, 20.1, 5.52, 21.04, 5.678, 21.37,
  7.108, 22.83, 7.5, 23.13, 7.646, 23.042, 8.318, 23.438, 7.438, 22.36, 7.18, 21.94,
]
const CN_DAY_DIGITS = ['〇', '一', '二', '三', '四', '五', '六', '七', '八', '九']

export interface LunarInfo {
  yearName: string
  monthName: string
  dayNumber: number | null
  dayText: string
  leap: boolean
  text: string
  zodiac: string
}

export interface CalendarInfo {
  iso: string
  key: string
  year: number
  month: number
  day: number
  weekday: number
  weekdayLabel: string
  dateLabel: string
  monthDay: string
  lunar: LunarInfo | null
  lunarText: string
  ganzhiYear: string
  zodiac: string
  ganzhiText: string
  term: { current: { name: string; date: string } | null; next: { name: string; date: string } | null; daysToNext: number | null; approximate: boolean }
  approx: string[]
}

const pad2 = (n: number) => (n < 10 ? `0${n}` : String(n))

export function dateKey(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

export function dateLabel(date: Date): string {
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 · ${WEEKDAY_LABELS[date.getDay()]}曜日`
}

/** 农历日 → 中文（1 → 初一，20 → 二十，22 → 廿二，30 → 三十）。 */
export function lunarDayText(day: unknown): string {
  const n = Number(day)
  if (!Number.isFinite(n) || n < 1 || n > 30) return ''
  if (n <= 10) return `初${n === 10 ? '十' : CN_DAY_DIGITS[n]}`
  if (n < 20) return `十${CN_DAY_DIGITS[n - 10]}`
  if (n === 20) return '二十'
  if (n === 30) return '三十'
  return `廿${CN_DAY_DIGITS[n - 20]}`
}

let lunarFormatter: Intl.DateTimeFormat | null = null
let lunarFormatterBroken = false

function getLunarFormatter(): Intl.DateTimeFormat | null {
  if (lunarFormatter || lunarFormatterBroken) return lunarFormatter
  try {
    lunarFormatter = new Intl.DateTimeFormat('zh-CN-u-ca-chinese', { year: 'numeric', month: 'long', day: 'numeric' })
  } catch {
    lunarFormatterBroken = true
  }
  return lunarFormatter
}

/** ICU 不可用时返回 null，调用方要如实说明，不编造农历。 */
export function lunarInfo(date: Date): LunarInfo | null {
  const formatter = getLunarFormatter()
  if (!formatter) return null
  let parts: Intl.DateTimeFormatPart[]
  try { parts = formatter.formatToParts(date) } catch { return null }
  const pick = (type: string) => parts.find(part => part.type === type)?.value ?? ''
  const yearName = pick('yearName')
  const monthName = pick('month')
  const dayNumber = pick('day')
  if (!monthName && !dayNumber) return null
  const dayText = lunarDayText(dayNumber)
  const zodiacIndex = yearName ? [...'子丑寅卯辰巳午未申酉戌亥'].indexOf(yearName.slice(-1)) : -1
  return {
    yearName, monthName, dayNumber: Number(dayNumber) || null, dayText, leap: monthName.startsWith('闰'),
    text: `${monthName}${dayText}`, zodiac: zodiacIndex >= 0 ? ZODIAC[zodiacIndex] : '',
  }
}

function solarTermDate(year: number, index: number): Date {
  const y = year % 100
  const day = Math.floor(y * 0.2422 + SOLAR_TERM_C[index]) - Math.floor((y - 1) / 4)
  const month = Math.floor(index / 2) + 1
  return new Date(year, month - 1, Math.max(1, Math.min(31, day)))
}

export function solarTermInfo(date: Date): CalendarInfo['term'] {
  const year = date.getFullYear()
  const terms: { name: string; date: Date }[] = []
  for (const y of [year - 1, year, year + 1]) {
    for (let i = 0; i < SOLAR_TERM_NAMES.length; i += 1) terms.push({ name: SOLAR_TERM_NAMES[i], date: solarTermDate(y, i) })
  }
  terms.sort((a, b) => a.date.getTime() - b.date.getTime())
  const today = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  let current: { name: string; date: Date } | null = null
  let next: { name: string; date: Date } | null = null
  for (const term of terms) {
    if (term.date <= today) current = term
    else if (!next) next = term
  }
  const daysToNext = next ? Math.round((new Date(next.date.getFullYear(), next.date.getMonth(), next.date.getDate()).getTime() - today.getTime()) / 86400000) : null
  return {
    current: current ? { name: current.name, date: dateKey(current.date) } : null,
    next: next ? { name: next.name, date: dateKey(next.date) } : null,
    daysToNext, approximate: true,
  }
}

export function calendarInfo(input: Date | string | number = new Date()): CalendarInfo {
  const date = input instanceof Date ? input : new Date(input)
  const lunar = lunarInfo(date)
  const term = solarTermInfo(date)
  const approx: string[] = []
  if (term.approximate) approx.push('节气按通用公式推算，可能与天文历书相差 1 天')
  if (!lunar) approx.push('这台机器的运行时没有中国历数据，农历与干支未显示')
  return {
    iso: date.toISOString(),
    key: dateKey(date),
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate(),
    weekday: date.getDay(),
    weekdayLabel: `${WEEKDAY_LABELS[date.getDay()]}曜日`,
    dateLabel: dateLabel(date),
    monthDay: `${date.getMonth() + 1}月${date.getDate()}日`,
    lunar,
    lunarText: lunar ? `农历${lunar.text}` : '',
    ganzhiYear: lunar?.yearName ?? '',
    zodiac: lunar?.zodiac ?? '',
    ganzhiText: lunar ? `${lunar.yearName}年（${lunar.zodiac}）` : '',
    term,
    approx,
  }
}
