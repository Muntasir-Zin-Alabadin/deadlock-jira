# Privacy Policy — Deadlock for Jira

**Last Updated:** December 18, 2026

## 1. Zero External Data Egress ("Runs on Atlassian")

Deadlock runs 100% natively on Atlassian's Forge serverless infrastructure. The app makes zero external network calls and never transmits your Jira data, source code identifiers, or user information to third-party servers.

## 2. Data Processed & Stored

- **In-Memory Processing:** When scanning work items or resolving Teamwork Graph context, Deadlock processes Jira issue keys, summaries, descriptions, comments, components, and assignee account IDs strictly within your active user session (`asUser()`).
- **Forge Storage Cache:** Deadlock stores lightweight project scan snapshots in Atlassian Forge Key-Value Storage (`@forge/kvs`) isolated to your Jira tenant. Cached snapshots contain only Jira issue keys, collision counts, and extracted technical identifiers (routes, file paths, schema/env names, and components)—no personal user data or issue descriptions are persisted.

## 3. Data Deletion & Control

All cached scan data is isolated inside your Atlassian cloud tenant and is automatically deleted if you uninstall Deadlock from your Jira site.

## 4. Contact

For privacy questions or support, please open an issue on our GitHub repository or contact **muntasirza [at] gmail [dot] com**.
