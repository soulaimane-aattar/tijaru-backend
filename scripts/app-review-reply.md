# App Store Review Reply — Tijaru

## 1. App Demo Access

We are providing a fully configured demo account so your review team can explore all features directly on device:

- **Email:** demo@tijaru.com
- **Password:** soul.123

Upon login, the demo account includes pre-populated sample data (products, clients, invoices, delivery notes, expenses) representing a typical small business. Key flows to explore:

- **Login / Logout:** Email + password authentication
- **Account deletion:** Settings → "Supprimer mon compte" (full account deletion)
- **Core workflow:** Products → Create delivery note (bon) → Sign → Generate invoice → Record payment
- **POS:** Point-of-sale screen with barcode scanning, cart, and payment
- **Expenses:** Create expense with receipt photo (OCR auto-extracts amount/date)
- **Clients:** Customer management with categories, debt tracking, credit limits
- **Reports:** Sales, stock, and expense dashboards

There is no user-generated content, no paid content, and no in-app purchases.

## 2. Purpose and Target Audience

Tijaru is an all-in-one commerce management app built for small and medium businesses in Morocco. It replaces disconnected paper/spreadsheet workflows with a single mobile tool covering:

- **Inventory management** — product catalog, stock levels, multi-warehouse support, barcode scanning
- **Sales workflow** — delivery notes (bons de livraison), invoices (factures), estimates (devis), purchase orders
- **Point of Sale (POS)** — touch-friendly sales screen for retail/counter use
- **Client management** — customer directory, categories with credit limits, debt tracking
- **Expense tracking** — receipt photo capture with OCR, expense categorization
- **HR basics** — employee attendance tracking
- **Reporting** — sales, stock movement, and expense reports

**Problem solved:** Moroccan SMBs (épiceries, grossistes, retailers) currently manage stock and invoicing on paper or fragmented tools. Tijaru digitizes their full workflow in one app, reducing errors, enabling debt visibility, and producing professional invoices.

**Target audience:** Small business owners, shopkeepers, wholesalers, and their employees in Morocco.

## 3. Setup Instructions and Login Credentials

- Install and launch the app
- Log in with the demo credentials above
- The demo account has sample data pre-loaded: 15 products, 8 clients, sample invoices and delivery notes
- All features are accessible from the bottom tab bar and Settings screen
- No additional setup, configuration files, or external accounts are required

**Demo account credentials (for App Review Information → Notes field):**

- Email: demo@tijaru.com
- Password: soul.123

## 4. External Services, Tools, and Platforms

| Service | Purpose |
|---------|---------|
| Custom NestJS API (self-hosted) | Backend REST API — authentication, data storage, business logic |
| PostgreSQL (self-hosted) | Database with row-level security for multi-tenant isolation |
| RapidOCR (self-hosted Python service) | Receipt text extraction for expense tracking — runs on our infrastructure, no third-party API calls |
| Expo / React Native | Mobile framework |
| PostHog (self-hosted compatible) | Anonymous usage analytics and error reporting |

No third-party AI services, no external payment processors, no external data providers. All data processing happens on our own infrastructure.

## 5. Regional Differences

The app functions consistently across all regions. The interface is in French (target market: Morocco). Currency defaults to MAD (Moroccan Dirham). No features are region-locked or geo-restricted.

## 6. Regulated Industry / Third-Party Material

Tijaru does not operate in a regulated industry. It is a general-purpose business management tool. It does not process payments (it records them), does not provide financial advice, and contains no protected third-party material. All content is user-generated business data.
