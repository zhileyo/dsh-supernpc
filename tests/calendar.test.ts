import { test } from 'node:test'
import assert from 'node:assert/strict'
import { calendarInfo } from '../src/calendar.ts'

test('农历年和生肖在春节切换，闰月明确标识', () => {
  const eve = calendarInfo(new Date(2025, 0, 28, 12))
  const spring = calendarInfo(new Date(2025, 0, 29, 12))
  const leap = calendarInfo(new Date(2025, 6, 25, 12))
  assert.equal(eve.ganzhiYear, '甲辰')
  assert.equal(eve.zodiac, '龙')
  assert.equal(spring.ganzhiYear, '乙巳')
  assert.equal(spring.lunarText, '农历正月初一')
  assert.equal(spring.zodiac, '蛇')
  assert.equal(leap.lunar?.leap, true)
  assert.equal(leap.lunarText, '农历闰六月初一')
})

test('节气跨年仍有前后区间，并保留近似误差提示', () => {
  const info = calendarInfo(new Date(2026, 0, 1, 12))
  assert.equal(info.key, '2026-01-01')
  assert.equal(info.term.current?.name, '冬至')
  assert.ok(info.term.current!.date.startsWith('2025-'))
  assert.equal(info.term.next?.name, '小寒')
  assert.ok(info.term.next!.date.startsWith('2026-'))
  assert.equal(info.term.approximate, true)
  assert.match(info.approx.join(' '), /相差 1 天/)
})
