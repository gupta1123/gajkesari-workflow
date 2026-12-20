# Gajkesari release checklist

Record the date, operator, target Git SHA, previous working versions and check results for each release. Mark a check as blocked if it could not run.

## Before deploying

- [ ] Fetch origin, inspect `git status -sb` and compare both sides with `git log --left-right --oneline HEAD...origin/main`. Preserve unpublished work. Fast-forward only when safe.
- [ ] Compare the published Netlify commit, current Heroku release and installed connector with the target. Use `git diff --name-status <deployed> <target>` to check each component, shared packages, build scripts and lockfiles. An older commit may contain identical service code.
- [ ] Run `npm run typecheck`, `npm run test:tally-bridge` and `node --test "apps/api/src/**/*.test.mjs" "apps/api/worker/*.test.mjs" "apps/gajkesari-web/src/lib/*.test.mjs" "apps/cash-discount-gateway/src/*.test.mjs"`. Review failures before publishing.
- [ ] Check compatibility with older connectors. Test the new connector first when the API requires new balance evidence. Keep unverified reminders blocked.

## Publish and verify

- [ ] Build with `npm run installer:tally-bridge:nsis`. Sign with `scripts/sign-operator-release.ps1 -Version <version>`. Verify the manifest signature, file size, SHA-256 and updater SHA-512. Record Windows Authenticode status separately.
- [ ] Install on the test PC. Check the installed app version, bridge version, saved pairing, heartbeat and Tally company and financial year.
- [ ] Stage both GitHub releases against the tested commit. Check installer and signed manifest on both, plus blockmap and latest.yml on the updater. Verify uploaded hashes. Publish operator-connector-v<version> first and <version> second. Confirm the latest updater release.
- [ ] Deploy the tested API commit to gajkesari-workflow. Check the current release SHA, web and worker dynos, authenticated API access, and connector reconnection after restart.
- [ ] Confirm the Netlify production deploy for gajkesari-workflow is ready and serves the intended frontend. Verify the dashboard loads with the test account.

## Test company only

- [ ] Compare gross invoices, unapplied credits, advances and net balances against the same Tally ledger and date. Verify paid, ambiguous and unallocated cases are held. Use a test transport for reminder delivery.
- [ ] Check a cash discount calculation, debit note preview and duplicate prevention. Use an isolated test company for posting and readback.
- [ ] Check a sample bank statement through extraction, ledger matching, duplicate detection and test voucher readback. Never send a real customer message or post to live books during release checks.
- [ ] If a regression occurs, pause affected operations. Restore compatible known-good versions, recheck balances and inspect posting receipts before retrying anything. Record outstanding checks and any rollback.
