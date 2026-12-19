# HR: attendance, requests, suggested deductions, employee card, login and activity logs

Agreed with the owner on 2026-12-19 (in chat, section by section). The owner asked to start building
without a separate review of this file.

## Goal
Know who works and when, deduct fairly (the admin always decides), and give each employee and the
admin one card with salary, commissions, overtime, deductions and loans. Money stays in accounting.

## Data (Exios-Api/hr)
- **HrSettings** (one document): per office default plan (days and hours, location lat/lng, radius in
  metres), grace minutes (15), overtime rate (×1), leave switch (off) with yearly annual/sick days,
  reminder minutes (10).
- **WorkPlan** per user, with `from` day (a later plan replaces an earlier one from its day):
  `type` office | part_time | flexible | remote | none; `days` {0..6: {start, end}}; flexible:
  `dailyHours` or `weeklyHours`; flags `checkLocation`, `suggestDeductions`, `remind`, `widget`.
  No plan = none (nothing applied).
- **Holiday**: day, name.
- **AttendanceDay** per user and day: punches [{in, out, inPlace, outPlace}], place = {lat, lng,
  accuracy, distance, inside (bool|null)}; `fixedBy` notes for admin corrections.
- **HrRequest**: kind permission | annual | sick | overtime; day (and `to` day for leave); from/to
  hours; reason; attachment; status pending | approved | rejected; decidedBy/at, note; overtime keeps
  approved minutes and the adjustment made.
- **HrSuggestion**: user, day, kind late | early | absence, minutes, amount (whole number, salary
  currency), status suggested | approved | canceled, adjustmentId, history [{at, by, action, before, after}].
- **LoginLog**: user (or username tried), at, ok, reason, ip, userAgent; logout. TTL 1 year.
- **ActivityDay**: user, day, first, last, minutes (distinct minutes with a request). TTL 1 year.

## Rules (hr/calc.js, pure)
- The day's plan: holiday or approved leave → nothing; plan type none → nothing; part_time/office →
  that weekday's hours (no hours → day off); flexible → quota only; remote → as office if
  `suggestDeductions`, else nothing.
- Late = first in − start; counted whole only beyond grace. Early = end − last out, same grace.
  Approved permission hours are taken out of both. No punch on a work day = absence (full day).
  An open day (in without out) → no early-leave suggestion until fixed.
- Flexible: worked minutes below quota (daily, or weekly on the week's last work day) → shortfall.
- Minute rate = base salary ÷ work days of that month in the plan ÷ day hours ÷ 60; absence = one
  day's pay. Amount rounded to the nearest whole number; under 1 → no suggestion.
- Overtime is never automatic: only an approved overtime request or an admin entry; amount = hours ×
  hour rate × overtime rate, whole number.

## Flow
- Nightly (and catch-up hourly) for the day before: suggestions per employee (idempotent key
  user+day+kind). Admin approves (→ accounting Adjustment deduction, month of the day), edits
  (whole number) or cancels with a reason. After approval, edit/delete allowed while the salary of
  that month is not paid (accounting refuses otherwise); every change kept in history.
- Approved overtime → accounting Adjustment kind commission, reason «إضافي …», marked `source: overtime`.
- Reminder: a staff member with `remind` and no check-in 10 minutes after start gets a notification;
  the widget stays on every page until check-in, and grows again near the end if no check-out.

## Permissions
Own page («حضوري») for every staff member with a login. `hr_view`: every card, attendance, logins
and activity, read only. `hr_manage`: approve, edit, delete, fix attendance, settings, plans.
Salaries themselves stay edited in accounting.

## Login and activity
Every sign-in attempt of a staff account (ok or why not), IP and device. Every authenticated staff
request marks the minute (in memory, written at most once a minute per person). Active now = last
seen within 5 minutes. Shown beside attendance; activity is system use only, never a deduction basis.

## Admin pages
- `/attendance` (everyone): today, check in/out, requests, my month, my card.
- Widget on every page (right side) for staff with a plan that wants it.
- `/hr` (hr_view/hr_manage): Today, To review, Employees (cards + PDF), Attendance log, Logins &
  activity, Settings (offices, plans, holidays, grace, overtime rate, leave switch).
