# Security Policy

## Supported Versions

We support the latest minor release line. Fixes ship as a patch on that line, so upgrade
to the newest 2.0.x release to receive them. The 1.x releases get no more fixes. To upgrade, follow
[Upgrade to 2.0](https://docs.stratum-hq.org/guides/v2-migration/).

| Version | Supported |
|---|---|
| 2.0.x | Yes |
| < 2.0 | No |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

Email us at **security@stratum-hq.org** with:

- A description of the vulnerability and its potential impact
- Steps to reproduce or a proof-of-concept
- Any relevant logs, screenshots, or code snippets

### What to Expect

- **Acknowledgment** within 48 hours confirming receipt
- **Status update** within 7 days with an initial assessment
- **Fix timeline** communicated once the issue is confirmed; critical issues are prioritized for rapid patching
- **Credit** in the release notes if you wish to be acknowledged

We ask that you give us reasonable time to address the issue before any public disclosure.

## Scope

The following are considered in-scope vulnerabilities:

- Authentication or authorization bypass
- Sensitive data leakage (credentials, session tokens, user data)
- SQL injection or other injection attacks
- Cryptographic weaknesses (key derivation, token generation)
- Remote code execution
- Privilege escalation

Out of scope: issues in dependencies (report those upstream), theoretical vulnerabilities without a realistic attack path, and issues in unsupported versions.
