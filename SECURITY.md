# Security policy

Dot.Brain holds the Dot ecosystem's knowledge and runs the Dot Guardian, which watches the live Dot platforms
and can raise issues on their repositories. We take reports about its security seriously and thank everyone
who makes one.

## Reporting a vulnerability

Email **privacy@infodot.co.za** (BluePin's Information Officer, who also handles security reports) with the
subject line "Security report: Dot.Brain" and:

- what you found and where (file and line, workflow, or request);
- the steps to reproduce it, and what an attacker could do with it;
- how to reach you.

Please do **not** open a public GitHub issue or pull request for a vulnerability. Do not test against the live
Dot platforms, their health endpoints or Dot.Memory beyond what you need to show the problem, and never use a
credential you were not given.

## What happens next

- We acknowledge your report within **3 working days**.
- We tell you what we found and our plan within **10 working days**.
- Critical and high-severity issues are fixed as a priority, and we tell you when the fix is live.
- We credit you when the fix ships, unless you would rather we did not.

## Scope

The code and workflows in this repository: the guardian and its clock (`services/guardian`,
`services/guardian-trigger`), the collectors and the other services under `services/`, and the GitHub
Actions workflows. Of particular interest: anything that lets monitored content, a pull request or a
manifest change make the guardian act on a platform, or that exposes its credentials.

Out of scope: denial-of-service and volumetric testing, social engineering, physical attacks, reports from
automated scanners without a demonstrated impact, and the Dot platforms themselves (each has its own policy).
