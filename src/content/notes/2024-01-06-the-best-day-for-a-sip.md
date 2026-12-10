---
title: "The best day for a SIP"
date: "2024-01-06T11:36:50+05:30"
topics: ["Markets","Money"]
origin: {"site":"linkedin","url":"https://www.linkedin.com/feed/update/urn%3Ali%3Ashare%3A7149280129813274624"}
---

Got bored and decided to dive into an Excel task.

Task: Figure out the best date/day for investing in SIP using XIRR.  
Data Set: Nifty 500 TRI  
Time Frame: 01-01-1999 to 29-12-2023 (25 years)  
Time to complete: 168 minutes

Steps:

[1] Get TRI data from SQL Server.

[2] Recognize that not every date/day of the month/week is a trading day. Modify the data by using calendar dates instead of trading dates.

[3] Address the absence of NAVs on all calendar dates. Assume that if SIP were to deduct on a non-trading day, then the NAV of the next trading day should be taken. Use INDEX, MATCH, IF, and ISNUMBER to instruct Excel to take the +1 row if the date doesn't exist in our array. VLOOKUP doesn't help!

[4] With all dates and NAVs in place, determine the SIP deduction amounts/allocated units at our SIP date (1, 2, 3 … 28, 29, 30) or day (Monday, Tuesday … Saturday, Sunday).

[5] For monthly SIPs, create a custom function to ensure accurate deductions. Account for cases where the SIP date is set to 31, but the month doesn't have 31 days. Excel should take the lower of your SIP date or EOMONTH to prevent missing a month during SIP.

[6] With SIP deduction values, date of investments, and final portfolio value as of 31-12-2023 available, apply a simple XIRR function to compute results.

Observations:
- Investing on Mondays and the 23rd yields the highest returns.
- Investing in the last 10 days of the month proves more lucrative than the first 10 days.
- Surprisingly, Saturdays and Sundays, without trading days, still generate returns mainly due to Monday.

Follow for more financial tips and save 9 bps on your investments ! 🤡
