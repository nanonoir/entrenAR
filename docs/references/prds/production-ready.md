# PRD — EntrenAR Production Showcase Deployment

## 1. Objective

Deploy EntrenAR as a publicly accessible, persistent, fully functional personal ecommerce showcase at https://entrenar.shop.

The deployment must demonstrate the existing storefront, commerce operations, administrative CRM, inventory management, and Mercado Pago integration without operating as a real commercial store or depending on the owner's local machine.

Target additional recurring infrastructure cost: USD 0.

## 2. Baseline

Repository: https://github.com/nanonoir/entrenAR

Production branch: `main`

The existing application includes:

- Next.js storefront and administrative CRM.
- Independent NestJS backend.
- Prisma 7 and PostgreSQL.
- Docker-based development infrastructure.
- Imported catalog containing 649 products, 1,119 variants, and 3,790 image records.
- Existing Cloudflare R2 assets.
- CRM showcase data generation and reset mechanisms.
- Mercado Pago Card Payment Brick and Orders API integration.
- Payment expiry, webhook processing, reconciliation, and inventory compensation workers.

The latest completed delivery is Mercado Pago integration, merged through PR #214. All historical implementation and verification claims must be reconciled against the current repository.

## 3. Infrastructure Requirements

| Component | Requirement |
|---|---|
| Frontend | Vercel Hobby |
| Backend | Existing NestJS application on a separate Vercel Hobby project |
| Database | Neon Free, owner's personal account |
| ORM | Existing Prisma 7 implementation |
| DNS | Cloudflare |
| Object storage | Cloudflare R2 |
| Storefront domain | entrenar.shop |
| API domain | api.entrenar.shop |
| Assets domain | assets.entrenar.shop |
| Payment gateway | Mercado Pago Sandbox |
| Production branch | main |

Deploy NestJS as a Vercel Function rather than a resident Docker process. Move payment deadlines and recovery to durable scheduling with validated timing, retries, and zero additional recurring cost. Keep public payments disabled until this is verified.

No additional paid services or plan upgrades are permitted without explicit owner approval.

## 4. Functional Requirements

### FR-01 — Production Deployment

- Deploy the storefront and administrative CRM on Vercel.
- Deploy the existing NestJS backend on a compatible hosting environment.
- Configure the existing domain, required subdomains, DNS records, and HTTPS certificates.
- Remove all production dependencies on localhost, development tunnels, and local processes.
- Preserve unrelated infrastructure and DNS records.
- Verify compliance with applicable hosting plans and acceptable-use policies.

### FR-02 — Neon PostgreSQL

- Create a dedicated EntrenAR project within the owner's personal Neon account.
- Use the Free plan.
- Preserve compatibility with the existing PostgreSQL schema, Prisma migrations, constraints, triggers, and transactional guarantees.
- Configure appropriate runtime connections, migration connections, pooling, timeouts, and connection recovery.
- Isolate production, development, preview, and test environments.
- Preserve scale-to-zero behavior during inactivity.
- Verify database size, compute consumption, storage consumption, and account-level quotas.
- Establish independent backup and recovery procedures.
- Do not use artificial keep-alive requests.

### FR-03 — Catalog and Data Migration

- Migrate the existing catalog, categories, variants, inventory, media references, and required commerce configuration.
- Preserve relationships and data integrity.
- Populate the CRM with coherent showcase records.
- Exclude private authentication records, existing refresh tokens, unnecessary test fixtures, real customer information, and private payment information.
- Use synthetic identities and demonstration data.
- Perform migration reconciliation and verify record counts.
- Preserve the existing local database without destructive modifications.

### FR-04 — Cloudflare Infrastructure

- Inspect the owner's existing Cloudflare account, domain configuration, R2 buckets, and asset delivery infrastructure.
- Reuse existing resources whenever possible.
- Provision missing resources only when required.
- Preserve existing R2 objects and public asset references.
- Configure secure HTTPS asset delivery and appropriate caching.
- Restrict write permissions and protect storage credentials.
- Verify that publicly displayed catalog content and media are authorized for public use.

### FR-05 — Public Storefront

- Allow anonymous visitors to browse the complete storefront.
- Preserve category navigation, product listings, product details, variant selection, search, cart, and checkout.
- Preserve existing customer account functionality where operationally safe.
- Support responsive desktop and mobile experiences.
- Ensure public pages operate against production infrastructure rather than local or mock dependencies.
- Preserve the existing visual identity.

### FR-06 — Demonstration Purchases

- Allow visitors to complete demonstration purchases.
- Preserve Mercado Pago Card Payment Brick and Orders API sandbox integration.
- Provide a reproducible and documented test purchase flow.
- Support approved payments, rejected payments, retries, payment expiry, webhook processing, and reconciliation.
- Ensure completed orders appear in the CRM and produce consistent inventory movements.
- Verify the provider's current sandbox requirements and restrictions.
- Prevent real payments, bank transfers, shipments, and unintended external communications.
- Keep the original Card Payment Brick and production-like checkout presentation, without simulation labels, notices, or prefilled card fields. Enforce Sandbox-only processing on the server; Sandbox does not prevent visitors from entering real card details into the provider-hosted Brick. EntrenAR must not receive or store raw card data. Document test cards and the absence of charges and shipping in the demonstration guide.

### FR-07 — Background Processing

- Preserve the correctness of payment expiry, webhook processing, reconciliation, and inventory compensation.
- Identify persistent processes and scheduled jobs incompatible with the selected hosting environment.
- Implement a reliable execution strategy compatible with Neon Free.
- Avoid continuous idle database polling that prevents scale-to-zero.
- Preserve idempotency, concurrency protection, retry policies, and existing payment lifecycle guarantees.
- Do not sacrifice business correctness to reduce infrastructure consumption.

### FR-08 — CRM Demonstration Access

- Preserve the existing administrative login route and CRM functionality.
- Do not promote administrative access through the public storefront.
- Document dedicated demonstration credentials in the repository.
- Maintain a separate private owner administrator account.
- Treat documented demonstration credentials as publicly accessible.
- Restrict demonstration access to prevent privilege escalation, credential changes, sensitive configuration changes, destructive bulk operations, and misuse of external integrations.
- Preserve meaningful interaction with sales, products, customers, inventory, discounts, and statistics.

### FR-09 — Daily Showcase Reset

- Run the showcase reset once per day. The exact execution minute may vary within Vercel Hobby's scheduling window.
- Inspect and reuse existing reset implementation, scheduling assets, and data-generation mechanisms.
- Restore a consistent demonstration baseline after visitor modifications.
- Prevent conflicts with pending payments, active checkout sessions, webhooks, and concurrent inventory operations.
- Preserve authentication infrastructure, catalog integrity, and append-only ledger guarantees.
- Ensure reset operations are safe, idempotent, and observable.
- Avoid unnecessary database activation when no reset work is required, provided existing reset semantics are preserved.

### FR-10 — Security and Abuse Prevention

- Review authentication, authorization, session isolation, cookies, CORS, CSRF, security headers, and public API exposure.
- Enforce appropriate rate limits on public and administrative operations.
- Prevent automated abuse from exhausting infrastructure quotas.
- Protect environment variables, database credentials, payment credentials, API tokens, and administrative secrets.
- Ensure public demonstration users cannot access sensitive operational functionality.
- Review dependencies and production configuration for exploitable vulnerabilities.
- Prevent sensitive information from appearing in logs, source control, documentation, or build artifacts.

### FR-11 — Deployment Automation

- Configure reproducible deployment workflows from `main`.
- Automate frontend and backend deployments.
- Apply database migrations through controlled release procedures.
- Isolate preview deployments from production data and external side effects.
- Establish quality gates, health checks, deployment verification, and rollback procedures.
- Prevent unverified changes from automatically reaching production.

### FR-12 — Operational Documentation

Update repository documentation with:

- Production architecture and infrastructure inventory.
- Public application URLs.
- Demonstration access instructions.
- Sandbox checkout instructions.
- Environment configuration requirements.
- Deployment and rollback procedures.
- Backup and recovery procedures.
- Reset behavior and operational limitations.
- Infrastructure quotas and expected recurring costs.

Documentation must not expose private credentials.

## 5. Non-Goals

- Operating a real commercial ecommerce business.
- Accepting live payments or fulfilling real shipments.
- Introducing new business modules.
- Adding AI integrations.
- Redesigning the storefront or CRM.
- Rewriting the existing backend.
- Replacing established technologies without demonstrated necessity.
- Resolving unrelated technical debt.
- Purchasing additional infrastructure.

## 6. Acceptance Criteria

The delivery is complete when:

- [ ] https://entrenar.shop is publicly accessible over HTTPS.
- [ ] The storefront and CRM operate against the deployed NestJS backend.
- [ ] Neon Free hosts the persistent production database.
- [ ] Catalog records, relationships, images, and inventory are reconciled.
- [ ] Visitors can browse products and complete a documented sandbox purchase.
- [ ] Completed purchases appear in the CRM.
- [ ] Payment expiry, reconciliation, and inventory compensation work correctly.
- [ ] Payment processing remains reliable without exhausting idle database compute.
- [ ] Public demonstration credentials provide safe, restricted CRM access.
- [ ] The daily showcase reset is operational and concurrency-safe.
- [ ] Production authentication and security boundaries are verified.
- [ ] Desktop and mobile browser smoke tests pass.
- [ ] Relevant builds, type checks, lint checks, and regression tests pass.
- [ ] Deployment, migration, backup, and rollback procedures are verified.
- [ ] No private credentials or local personal data are exposed.
- [ ] No real financial transactions or shipments can occur.
- [ ] Expected additional recurring infrastructure cost is USD 0.
- [ ] Repository documentation reflects the deployed system.

## 7. Delivery Constraints

- Prefer the smallest reliable implementation that satisfies all requirements.
- Preserve existing architecture, business invariants, and validated behavior.
- Reuse existing infrastructure and implementation wherever possible.
- Do not weaken security or transactional guarantees to accommodate free-tier limitations.
- Do not perform destructive operations against existing local data or unrelated infrastructure.
- Record architectural decisions, tradeoffs, deviations, and remaining limitations.
- Verify current official provider documentation before making infrastructure decisions.
- Escalate only unavoidable blockers, missing authorization, paid infrastructure requirements, hosting-policy conflicts, or destructive operations.
