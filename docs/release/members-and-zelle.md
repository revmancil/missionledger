# Releasing member records and Zelle matching

Branch: `feature/giving-match`. It also carries the Cash Flow report fix. Merging it to `main` puts it live.

## What changes for people already using MissionLedger

This applies to **Enterprise organizations only**, and to every one of them, not just the church that asked.

- Anyone without finance access stops seeing who gave: register, reports, dashboard, audit log. That includes
  Admins who keep the books, and you when impersonating from the admin console. Amounts and totals don't change.
- The same people can no longer open an uploaded bank statement, or a file attached to a deposit.
- Member records are off until granted (Primary Admins have them). Pastoral notes are off for everyone,
  Primary Admins included, until switched on by name.

## Before the release day

- [ ] You've tried it in the test copy.
- [ ] In the admin console, list the Enterprise organizations. Tell each Primary Admin about the change above.
- [ ] In the church's **Admin Users** page (live today), give the bookkeeper **finance access**.
- [ ] Agree who may see member records, and who (if anyone) may see pastoral notes.
- [ ] In Render, confirm `APP_ENCRYPTION_KEY` is set. Pastoral notes can't be saved without it.
- [ ] Confirm Supabase has a backup from today or yesterday.

## Release

Pick a quiet time, not a Sunday or a payroll day.

- [ ] Merge `feature/giving-match` into `main`.
- [ ] In the Render log, wait for the new version to start. Compare any `Schema migration error` lines with the
      previous deploy's log: there should be no new ones.
- [ ] Wait for Vercel to finish too. For a few minutes the two may not match.

## Check right away

- [ ] Sign in as a Primary Admin: dashboard, Bank Register and Reports load, and names show.
- [ ] Open **Members** and **Zelle Givers**.
- [ ] Sign in as someone without finance access: deposits read "Deposit (name hidden)".
- [ ] Grant member and pastoral access as agreed.

## If something is wrong

Roll back the Render deploy and the Vercel deploy to the previous ones. The new tables and columns can stay:
the old version ignores them. Nothing is deleted by releasing or rolling back.

## Afterward

- [ ] Re-import the church's history from bank statements. Zelle gifts are only marked by imports made after
      this release.
- [ ] Then match names on **Zelle Givers**.
